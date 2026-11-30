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
