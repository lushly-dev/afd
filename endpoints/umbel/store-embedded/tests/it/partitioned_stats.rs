//! Exact filtering in the embedded stores (phase 5 sections 9.1 and 9.2, D125), where it depends
//! on the embedded backend's own bounds. The differential probes that hold for every backend
//! (statistics, prefixes, snippets, ties, recall's BM25) moved to the conformance suite's
//! `exactness` and `memory_exactness` groups (phase 6 section 3.3); what stays is ties past the
//! embedded index's collection window, and memory recall's ceiling through its `testkit` seam.

// Integration-test helpers fail by panicking; clippy exempts only `#[test]` bodies themselves.
use umbel_store::conformance::samples;
use umbel_store::{ChunkHit, IndexChunk, IndexFilters, IndexQuery, ReaderFilter, SearchIndex};
use umbel_store_embedded::{StoreOptions, TantivyIndex};

fn reader(tokens: &[&str]) -> ReaderFilter {
    ReaderFilter::tokens(tokens.iter().copied()).expect("a valid reader")
}

fn bo() -> ReaderFilter {
    reader(&["space", "principal:human:bo"])
}

fn ada() -> ReaderFilter {
    reader(&["space", "principal:human:ada"])
}

fn ask(text: &str) -> IndexQuery {
    IndexQuery {
        text: text.to_owned(),
        filters: IndexFilters::default(),
        limit: 50,
    }
}

fn chunk(doc: &str, ordinal: u32, title: &str, body: &str, access: &[&str]) -> IndexChunk {
    let mut chunk = samples::chunk(doc, ordinal, title, body, access);
    chunk.tags = vec!["ops".into(), format!("tag-{}", body.len() % 3)];
    chunk.description = Some(format!("about {title}"));
    if let serde_json::Value::Object(meta) =
        serde_json::json!({ "team": if body.len().is_multiple_of(2) { "ops" } else { "dev" } })
    {
        chunk.meta = meta;
    }
    chunk
}

/// Replace each document with its chunks, in one commit at `applied`.
fn commit(index: &TantivyIndex, docs: Vec<(String, Vec<IndexChunk>)>, applied: u64) {
    let mut writer = index.writer().expect("a writer");
    for (doc, chunks) in docs {
        writer.replace(&doc, chunks).expect("replace");
    }
    writer.commit(applied).expect("commit");
}

fn one(doc: &str, title: &str, body: &str, access: &[&str]) -> (String, Vec<IndexChunk>) {
    (doc.to_owned(), vec![chunk(doc, 0, title, body, access)])
}

/// What the reader sees, as bytes: every hit with its score, snippet and chunk.
fn seen(index: &TantivyIndex, query: &IndexQuery, reader: &ReaderFilter) -> String {
    let hits: Vec<ChunkHit> = index.search(query, reader).expect("search");
    serde_json::to_string(&hits).expect("json")
}

fn visible() -> Vec<(String, Vec<IndexChunk>)> {
    vec![
        one(
            "a/runbook",
            "Rollout runbook",
            "The rollout starts with a canary release, then the fleet follows.",
            &["space"],
        ),
        one(
            "a/plan",
            "Plan",
            "A rollout plan for the quarter: canary first, fleet later, rollback ready.",
            &["principal:human:bo"],
        ),
        (
            "a/long".to_owned(),
            vec![
                chunk(
                    "a/long",
                    0,
                    "Fleet notes",
                    "Fleet fleet fleet. The canary release went well.",
                    &["space"],
                ),
                chunk(
                    "a/long",
                    1,
                    "Fleet notes",
                    "Rolling restarts of the fleet; the rollout paused once.",
                    &["space"],
                ),
            ],
        ),
        one(
            "b/other",
            "Unrelated",
            "Nothing here mentions the deploy words at all.",
            &["space", "principal:human:ada"],
        ),
    ]
}

/// #3298: prefix expansion work (terms visited) is invariant to hidden terms, even with 20,000
/// hidden `rol…` terms committed and after reopening cold.
#[test]
fn a_prefix_walk_visits_zero_hidden_terms() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let index = TantivyIndex::open(dir.path(), "main", StoreOptions::default()).expect("opening");
    commit(&index, visible(), 1);

    // Measure baseline work for bo across both bare `rol*` (6 default fields) and `body:rol*`.
    index.reset_prefix_terms_visited();
    let baseline_bare = seen(&index, &ask("rol*"), &bo());
    let bare_before = index.prefix_terms_visited();
    index.reset_prefix_terms_visited();
    let baseline_body = seen(&index, &ask("body:rol*"), &bo());
    let body_before = index.prefix_terms_visited();
    assert!(bare_before > 0 && body_before > 0, "baseline visited terms");

    // Commit 20,000 distinct hidden `rolaa…` terms readable only by ada across several chunks.
    let mut bulk = Vec::new();
    for batch in 0..20 {
        let words: String = (0..1_000)
            .map(|n| format!("rolaa{:05}", batch * 1_000 + n))
            .collect::<Vec<_>>()
            .join(" ");
        bulk.push(one(
            &format!("h/bulk-{batch}"),
            &format!("rolaa{:05}", batch),
            &words,
            &["group:ada"],
        ));
    }
    commit(&index, bulk, 2);

    // Warm handle: exact same results and exact same terms visited (zero hidden terms visited).
    index.reset_prefix_terms_visited();
    assert_eq!(seen(&index, &ask("rol*"), &bo()), baseline_bare);
    assert_eq!(
        index.prefix_terms_visited(),
        bare_before,
        "hidden terms must not increase terms visited for bare prefix query"
    );
    index.reset_prefix_terms_visited();
    assert_eq!(seen(&index, &ask("body:rol*"), &bo()), baseline_body);
    assert_eq!(
        index.prefix_terms_visited(),
        body_before,
        "hidden terms must not increase terms visited for body prefix query"
    );

    // Cold handle (simulating restart or second process): still exact same work, 0 hidden terms.
    let cold = TantivyIndex::open(dir.path(), "main", StoreOptions::default()).expect("reopening");
    cold.reset_prefix_terms_visited();
    assert_eq!(seen(&cold, &ask("rol*"), &bo()), baseline_bare);
    assert_eq!(
        cold.prefix_terms_visited(),
        bare_before,
        "cold reopen must still visit zero hidden terms"
    );
    cold.reset_prefix_terms_visited();
    assert_eq!(seen(&cold, &ask("body:rol*"), &bo()), baseline_body);
    assert_eq!(cold.prefix_terms_visited(), body_before);
}

/// #3298: deleting a readable document invalidates the prefix cache (`delete_opstamp`), and a
/// multi-token reader hitting more than `MAX_EXPANSIONS` (256) readable terms gets the exact first
/// 256 byte-ordered union terms with bounded per-token work.
#[test]
fn prefix_cache_invalidates_on_delete_and_multi_token_caps_at_max_expansions() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let index = TantivyIndex::open(dir.path(), "main", StoreOptions::default()).expect("opening");
    // 1. Delete invalidation: commit a readable doc with unique prefix `zyx*`, warm cache, delete
    //    it, and verify `body:zyx*` immediately stops matching.
    commit(
        &index,
        vec![one("a/temp", "Temp", "zyxalpha zyxbeta", &["space"])],
        1,
    );
    assert_eq!(
        index
            .search(&ask("body:zyx*"), &bo())
            .expect("before")
            .len(),
        1
    );
    commit(&index, vec![("a/temp".to_owned(), Vec::new())], 2);
    assert!(
        index
            .search(&ask("body:zyx*"), &bo())
            .expect("after")
            .is_empty(),
        "deleting the readable doc must invalidate the cached prefix terms"
    );

    // 2. Multi-token `> MAX_EXPANSIONS` truncation parity: interleaved terms across `space` (even)
    //    and `principal:human:bo` (odd) plus 500 hidden `group:ada` terms sorting before them.
    let space_words: String = (0..200)
        .map(|n| format!("mcap{:04}", n * 2))
        .collect::<Vec<_>>()
        .join(" ");
    let bo_words: String = (0..200)
        .map(|n| format!("mcap{:04}", n * 2 + 1))
        .collect::<Vec<_>>()
        .join(" ");
    let hidden_words: String = (0..500)
        .map(|n| format!("mcaa{:04}", n))
        .collect::<Vec<_>>()
        .join(" ");
    commit(
        &index,
        vec![
            one("s/even", "Even", &space_words, &["space"]),
            one("b/odd", "Odd", &bo_words, &["principal:human:bo"]),
            one("h/ada", "Hidden", &hidden_words, &["group:ada"]),
            one("s/tail", "Tail", "mcap0999", &["space"]),
        ],
        3,
    );
    index.reset_prefix_terms_visited();
    let hits = index
        .search(&ask("body:mcap*"), &bo())
        .expect("multi-token");
    let docs: Vec<&str> = hits.iter().map(|h| h.doc.as_str()).collect();
    assert!(
        docs.contains(&"s/even") && docs.contains(&"b/odd"),
        "{docs:?}"
    );
    assert!(
        !docs.contains(&"s/tail"),
        "mcap0999 is beyond the first 256 byte-ordered union terms: {docs:?}"
    );
    // At most 256 terms per readable token (2 tokens => <= 512 + tiny boundary overhead).
    assert!(
        index.prefix_terms_visited() <= 520,
        "multi-token prefix work must stay bounded: visited={}",
        index.prefix_terms_visited()
    );
}

/// The review's I1: more tied chunks than any window, written in reverse id order between
/// hidden commits that move segment layout, still keep exactly the first by document id.
#[test]
fn ties_past_any_window_keep_the_first_by_document_id_whatever_the_segments() {
    const TIED: usize = 4_200;
    let tied = |n: usize| one(&format!("t/tie-{n:05}"), "Tie", "zebra stripes", &["space"]);
    let build = |with_hidden: bool| {
        let dir = tempfile::tempdir().expect("a temporary directory");
        let index =
            TantivyIndex::open(dir.path(), "main", StoreOptions::default()).expect("opening");
        let mut applied = 0;
        for batch in (0..TIED).rev().collect::<Vec<_>>().chunks(700) {
            applied += 1;
            commit(&index, batch.iter().map(|&n| tied(n)).collect(), applied);
            if with_hidden {
                applied += 1;
                let hidden = (0..50)
                    .map(|n| {
                        one(
                            &format!("h/zebra-{applied}-{n}"),
                            "Zebra",
                            "zebra stripes zebra",
                            &["principal:human:ada"],
                        )
                    })
                    .collect();
                commit(&index, hidden, applied);
            }
        }
        (dir, index)
    };
    let (_plain_dir, plain) = build(false);
    let (_mixed_dir, mixed) = build(true);
    let first: Vec<String> = (0..10).map(|n| format!("t/tie-{n:05}")).collect();
    for text in ["zebra", "zeb*", "body:zebra stripes"] {
        let query = IndexQuery {
            limit: 10,
            ..ask(text)
        };
        let hits = mixed.search(&query, &bo()).expect("search");
        let docs: Vec<String> = hits.iter().map(|h| h.doc.clone()).collect();
        assert_eq!(docs, first, "`{text}`");
        assert_eq!(
            seen(&mixed, &query, &bo()),
            seen(&plain, &query, &bo()),
            "`{text}`"
        );
    }
}

mod memory {
    //! Section 9.2: recall's BM25 per reader filter, and the ceiling.

    use umbel_store::conformance::samples;
    use umbel_store::memory::{
        AsOf, MAX_RECALL_MATCHES, MemoryStore, MemoryWrite, ReadFlags, RecallPage, RecallQuery,
        ScopeQuery,
    };
    use umbel_store::{MemoryQuery, ReaderFilter, StoreError};
    use umbel_store_embedded::{SqliteMemoryStore, StoreOptions};

    const ADA: &str = "human:ada";
    const BO: &str = "human:bo";
    const NOW: i64 = samples::MEMORY_AT + 60_000;

    fn bo() -> ReaderFilter {
        super::bo()
    }

    fn ada() -> ReaderFilter {
        super::ada()
    }

    fn open(dir: &std::path::Path) -> SqliteMemoryStore {
        SqliteMemoryStore::open(dir, "main", StoreOptions::default()).expect("opening")
    }

    fn entry(n: u64, owner: &str, access: &str, subject: &str, text: &str) -> MemoryWrite {
        let mut e = samples::memory_entry(n, owner, &[access], subject, text);
        samples::agree(&mut e);
        e
    }

    fn write(memory: &SqliteMemoryStore, at: i64, entries: Vec<MemoryWrite>) {
        for batch in entries.chunks(umbel_store::memory::MAX_MEMORY_BATCH) {
            memory
                .write(samples::memory_batch(at, batch.to_vec()))
                .expect("write");
        }
    }

    fn query(text: &str) -> RecallQuery {
        RecallQuery {
            query: MemoryQuery::parse(text).expect("a query"),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(NOW),
            flags: ReadFlags {
                include_flagged: true,
                include_expired: false,
                now: NOW,
            },
            limit: 200,
        }
    }

    fn recall(memory: &SqliteMemoryStore, text: &str, reader: &ReaderFilter) -> RecallPage {
        memory.recall(&query(text), reader).expect("recall")
    }

    fn ids(page: &RecallPage) -> Vec<String> {
        page.hits.iter().map(|h| h.record.id.clone()).collect()
    }

    /// Bo's records: `alpha` is rare for him and `beta` common, so the `alpha` record leads.
    fn bos(memory: &SqliteMemoryStore) {
        let p_bo = "principal:human:bo";
        let mut entries = vec![
            entry(1, BO, p_bo, "Alpha note", "alpha alpha comes first for bo"),
            entry(2, BO, p_bo, "Beta note", "beta beta comes second for bo"),
            entry(3, BO, "space", "Beta again", "beta in the team space"),
            entry(4, BO, p_bo, "More beta", "beta once more"),
        ];
        for n in 0..12 {
            entries.push(entry(
                10 + n,
                BO,
                p_bo,
                &format!("Filler {n}"),
                &format!("filler words number {n}"),
            ));
        }
        write(memory, samples::MEMORY_AT, entries);
    }

    #[test]
    fn past_the_ceiling_a_query_is_too_broad_counting_only_what_the_reader_reads() {
        assert_eq!(MAX_RECALL_MATCHES, 50_000, "section 9.2's ceiling");
        let dir = tempfile::tempdir().expect("a temporary directory");
        // The ceiling's code with a lower ceiling (the `testkit` seam), so the test need not
        // write fifty thousand records.
        let ceiling = 300;
        let memory = open(dir.path()).with_recall_ceiling(ceiling);
        bos(&memory);
        let p_ada = "principal:human:ada";
        let count = ceiling + 1;
        let hidden: Vec<MemoryWrite> = (0..count)
            .map(|n| {
                entry(
                    1000 + n,
                    ADA,
                    p_ada,
                    "Broad",
                    &format!("ubiquitous word {n}"),
                )
            })
            .collect();
        write(&memory, samples::MEMORY_AT + 1000, hidden);
        assert_eq!(
            memory.recall(&query("ubiquitous"), &ada()),
            Err(StoreError::QueryTooBroad { limit: ceiling }),
            "never a silent truncation"
        );
        // At the ceiling exactly, every match is ranked.
        let narrower = memory
            .recall(&query("+ubiquitous -299 -300"), &ada())
            .expect("recall");
        assert_eq!(narrower.hits.len(), 200, "the limit, after ranking all 299");
        // Bo reads none of them: his query is not broad, and answers as before they existed.
        assert!(recall(&memory, "ubiquitous", &bo()).hits.is_empty());
        assert_eq!(
            ids(&recall(&memory, "alpha", &bo())),
            [samples::memory_id(1)]
        );
    }
}
