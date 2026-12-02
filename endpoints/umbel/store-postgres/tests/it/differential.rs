//! Across-backends differential suite (phase 6 specification, section 3.3; D134, step 4f `#3311`):
//!
//! 1. Loads one seeded corpus of 2,000 documents and 5,000 memory records — including non-ASCII
//!    (`Ünïcödé`), CJK, combining sequences (`Cafe\u{0301}` beside `Café`), mixed-case ids
//!    (`Notes/Doc-0001` beside `notes/doc-0001`), and >32-token FTS5 snippet-windowing texts —
//!    identically into `umbel-store-embedded` and `umbel-store-postgres`.
//! 2. Verifies identical UTF-8 byte-ordered document listings across five readers, then runs
//!    5,000 seeded knowledge queries on every pass (clean, split documents, cold split index, and
//!    split memory) plus memory recalls across the five readers (clean and split memory: 100
//!    seeded and 3 targeted over-32-token snippet-parity recalls by default, or 5,000 seeded and
//!    3 targeted when `UMBEL_DIFFERENTIAL_FULL_RECALL=1` on scheduled/manual release runs; split
//!    documents: 7 seeded and 3 targeted; cold split index: 3 targeted), asserting identical
//!    knowledge document/chunk ids, scores to four decimal places, snippets, and memory recall
//!    orders across both backends.
//! 3. Runs `umbel-plugin-knowledge`'s real `knowledge-index` and `knowledge-eval` commands over
//!    the seeded 1,050-file, 2-space, 220-query eval fixture (`DEFAULT_SEED`) on both embedded and
//!    PostgreSQL, asserting equal eval reports (without `latency`) and passing `eval::gate::check`
//!    against `plugins/knowledge/eval/baseline.json` — cleanly, mid-rotation against the pre-built
//!    index, and after a mid-rotation `knowledge-index` rebuild across split document epochs.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use umbel_okf::{Ingest, Kind as OkfKind, analyze as okf_analyze, document_id as okf_doc_id};
use umbel_plugin_knowledge::eval::fixture::{self, DEFAULT_SEED, MEMBER};
use umbel_plugin_knowledge::eval::gate;
use umbel_plugin_knowledge::eval::metrics::round4;
use umbel_plugin_knowledge::eval::rng::Pcg32;
use umbel_sdk::{
    CallContext, ClockServices, CollectionInfo, CollectionMeta, ConfigServices, ContentServices,
    ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
    EventServices, GraphServices, GraphWriteServices, HostError, IndexServices, IndexWriteServices,
    LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices, Plugin,
    RandomServices, Reader, ReaderServices, RecordServices, RecordWriteServices,
};
use umbel_store::admin::{KeyAdmin, StoreAdmin};
use umbel_store::conformance::samples;
use umbel_store::memory::{
    AsOf, MemoryClass, MemoryQuery, MemoryScope, MemoryStore, MemoryWrite, ProjectMatch, ReadFlags,
    RecallQuery, ScopeQuery,
};
use umbel_store::{
    AccessSet, Actor, ActorKind, Authority, Change, ChunkHit, ContentHash, Direction, DocMeta,
    Document, DocumentStore, DocumentWrite, Edge, EdgeKey, Envelope, Expect, GraphBatch,
    GraphStore, IndexChunk, IndexFilters, IndexQuery, IndexWriterSession, ListQuery, Node, Origin,
    Page, ReaderFilter, Rev, SearchIndex, Sensitivity, Source, Status, StoreError, Subgraph,
};
use umbel_store_embedded::{SqliteMemoryStore, SqliteStore, StoreOptions, TantivyIndex};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgDocumentStore, PgGraphStore, PgIndex,
    PgMemoryStore, PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName, TestKeyService,
    TxAccess, begin_read_tx, fill_random, migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

const DIFFERENTIAL_SEED: u64 = 20_261_201;
const DOC_COUNT: usize = 2_000;
const MEMORY_COUNT: usize = 5_000;
const MEMORY_BATCH_SIZE: usize = 100;
const KNOWLEDGE_QUERY_COUNT: usize = 5_000;
/// Memory recalls run per pass across the 5 readers (all 5,000 records live in both stores;
/// `UMBEL_DIFFERENTIAL_FULL_RECALL=1` raises this to all 5,000 memory recalls on scheduled/manual
/// release runs, per "Amendments from step 4f").
const DEFAULT_MEMORY_RECALL_QUERIES: usize = 100;
const FULL_MEMORY_RECALL_QUERIES: usize = 5_000;

const VOCAB: &[&str] = &[
    "zephyr",
    "quartz",
    "velvet",
    "cinder",
    "harbor",
    "meadow",
    "lantern",
    "compass",
    "glacier",
    "orchard",
    "spindle",
    "kestrel",
    "thistle",
    "bastion",
    "solstice",
    "marigold",
    "cobble",
    "saffron",
    "prism",
    "tundra",
    "amber",
    "banyan",
    "garnet",
    "osprey",
    "fennel",
    "chalice",
    "yarrow",
    "basalt",
    "verbena",
    "citadel",
    "ünïcödé",
    "café",
    "naïve",
    "日本語",
    "中文",
    "한국어",
];

const COLLECTIONS: &[&str] = &["handbook", "runbooks", "notes", "specs"];
const DOC_TYPES: &[&str] = &["note", "guide", "runbook", "spec"];
const TAGS: &[&str] = &[
    "alpha",
    "beta",
    "ops",
    "security",
    "ünïcödé",
    "日本語",
    "MixedTag",
    "mixedtag",
];

#[derive(Clone)]
struct ReaderProfile {
    name: &'static str,
    tokens: &'static [&'static str],
}

const READERS: &[ReaderProfile] = &[
    ReaderProfile {
        name: "everyone",
        tokens: &["space"],
    },
    ReaderProfile {
        name: "ada",
        tokens: &["space", "principal:human:ada", "group:eng"],
    },
    ReaderProfile {
        name: "ben",
        tokens: &["space", "principal:human:ben", "group:ops"],
    },
    ReaderProfile {
        name: "cara",
        tokens: &["space", "principal:human:cara", "group:eng", "group:sec"],
    },
    ReaderProfile {
        name: "dana",
        tokens: &["principal:human:dana", "group:sec"],
    },
];

const ACCESS_BUCKETS: &[&[&str]] = &[
    &["space"],
    &["principal:human:ada", "group:eng"],
    &["principal:human:ben", "group:ops"],
    &["principal:human:cara", "group:sec"],
    &["principal:human:dana", "group:sec"],
    &["group:eng", "group:ops"],
    &["principal:human:ada"],
    &["principal:human:ben"],
];

const MEMORY_OWNERS: &[&str] = &[
    "human:ada",
    "human:ben",
    "human:cara",
    "human:dana",
    "human:erin",
];

struct PgTestEnv {
    content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_pool: umbel_store_postgres::PgPool,
    content_admin: umbel_store_postgres::PgAdminConnection,
    keyring: Arc<Keyring>,
}

impl PgTestEnv {
    fn start() -> Self {
        let content_cluster = PgCluster::start().expect("content cluster");
        let keyring_cluster = PgCluster::start().expect("keyring cluster");
        let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
        let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

        migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
        migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

        let ks = Arc::new(TestKeyService::new());
        let pg_kr = Arc::new(
            PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
        );
        let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
        Self {
            content_cluster,
            _keyring_cluster: keyring_cluster,
            content_pool,
            content_admin,
            keyring,
        }
    }

    fn provision_space(&self, space_id: &str, cache_root: &std::path::Path) -> PgSpaceContext {
        let mut naming_key = [0u8; 32];
        fill_random(&mut naming_key).expect("random naming key");
        let schema = SchemaName::for_space(&naming_key, space_id);
        migrate_space(
            &self.content_admin,
            &schema,
            self.content_cluster.runtime().user(),
            &format!("st-{space_id}"),
        )
        .expect("migrate_space");
        let ctx = PgSpaceContext::new(
            self.content_pool.clone(),
            Arc::clone(&self.keyring),
            "main",
            space_id,
            schema,
            DEFAULT_ROTATE_HOURS,
        )
        .with_index_cache_root(cache_root);
        ctx.key_admin().initialize_epoch().expect("init epoch 1");
        ctx
    }
}

fn distinct_epochs(ctx: &PgSpaceContext, table: &str) -> Vec<u64> {
    let pool = ctx.pool().clone();
    let inner = pool.inner().clone();
    let schema = ctx.schema().as_str().to_owned();
    let table = table.to_owned();
    pool.runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("pool client");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("read tx");
            let rows = tx
                .query(
                    &format!("SELECT DISTINCT epoch FROM {schema}.{table} ORDER BY epoch"),
                    &[],
                )
                .await
                .expect("distinct epochs query");
            tx.commit().await.expect("commit");
            Ok(rows
                .into_iter()
                .map(|r| u64::try_from(r.get::<_, i64>(0)).expect("non-negative epoch"))
                .collect())
        })
        .expect("distinct_epochs")
}

fn count_epoch(ctx: &PgSpaceContext, table: &str, epoch: u64) -> u64 {
    let pool = ctx.pool().clone();
    let inner = pool.inner().clone();
    let schema = ctx.schema().as_str().to_owned();
    let table = table.to_owned();
    let ep_i64 = i64::try_from(epoch).expect("epoch fits i64");
    pool.runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("pool client");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("read tx");
            let row = tx
                .query_one(
                    &format!("SELECT count(*) FROM {schema}.{table} WHERE epoch = $1"),
                    &[&ep_i64],
                )
                .await
                .expect("count epoch query");
            tx.commit().await.expect("commit");
            Ok(u64::try_from(row.get::<_, i64>(0)).expect("non-negative count"))
        })
        .expect("count_epoch")
}

fn reader_filter(profile: &ReaderProfile) -> ReaderFilter {
    ReaderFilter::tokens(profile.tokens.iter().copied()).expect("reader filter")
}

fn pick_word(rng: &mut Pcg32) -> &'static str {
    VOCAB[rng.index(VOCAB.len())]
}

fn build_seeded_documents(rng: &mut Pcg32) -> Vec<(DocumentWrite, IndexChunk)> {
    let mut out = Vec::with_capacity(DOC_COUNT);
    let mut used_ids = BTreeSet::new();

    // Plant explicit collation-sensitive ids first: mixed-case pairs, precomposed vs combining
    // sequences, Ünïcödé, and CJK scripts.
    let special_ids: Vec<(&str, String)> = vec![
        ("notes", "notes/doc-0001".to_owned()),
        ("notes", "notes/Doc-0001".to_owned()),
        ("notes", "notes/DOC-0001".to_owned()),
        ("handbook", "handbook/Alpha-01".to_owned()),
        ("handbook", "handbook/alpha-01".to_owned()),
        ("handbook", "handbook/Zebra-01".to_owned()),
        ("handbook", "handbook/apple-01".to_owned()),
        ("specs", "specs/Ünïcödé-01".to_owned()),
        ("specs", "specs/ünïcödé-01".to_owned()),
        ("specs", "specs/Café-01".to_owned()),
        ("specs", "specs/Cafe\u{0301}-01".to_owned()),
        ("specs", "specs/naïve-01".to_owned()),
        ("specs", "specs/nai\u{0308}ve-01".to_owned()),
        ("runbooks", "runbooks/日本語-文書-01".to_owned()),
        ("runbooks", "runbooks/中文-笔记-01".to_owned()),
        ("runbooks", "runbooks/한국어-문서-01".to_owned()),
    ];

    for i in 0..DOC_COUNT {
        let (collection, id) = if i < special_ids.len() {
            (special_ids[i].0, special_ids[i].1.clone())
        } else {
            let col = COLLECTIONS[i % COLLECTIONS.len()];
            let id = match i % 20 {
                0 => format!("{col}/Ünïcödé-{i:04}"),
                1 => format!("{col}/日本語-{i:04}"),
                2 => format!("{col}/Cafe\u{0301}-{i:04}"),
                3 => format!("{col}/Café-{i:04}"),
                4 => format!("{col}/MixedCase-{i:04}"),
                5 => format!("{col}/mixedcase-{i:04}"),
                _ => format!("{col}/doc-{i:04}"),
            };
            (col, id)
        };
        assert!(used_ids.insert(id.clone()), "duplicate seeded id `{id}`");

        let access = ACCESS_BUCKETS[rng.index(ACCESS_BUCKETS.len())];
        let doc_type = DOC_TYPES[rng.index(DOC_TYPES.len())];
        let tag_a = TAGS[rng.index(TAGS.len())];
        let tag_b = TAGS[rng.index(TAGS.len())];
        let mut tags = vec![tag_a.to_owned()];
        if tag_b != tag_a {
            tags.push(tag_b.to_owned());
        }
        let w1 = pick_word(rng);
        let w2 = pick_word(rng);
        let w3 = pick_word(rng);
        let w4 = pick_word(rng);
        let w5 = pick_word(rng);
        let w6 = pick_word(rng);
        let title = format!("Title {w1} {w2} #{i}");
        let body = format!(
            "Document {id} covers {w1} {w2} with {w3}, {w4}, {w5} and {w6}. \
             Extra context: Ünïcödé Café Cafe\u{0301} 日本語 topic-{:03}.",
            i % 100
        );

        let mut doc = samples::document(&id, access, &body, "trace-diff");
        doc.collection = collection.to_owned();
        doc.path = format!("{}.md", id.trim_start_matches(&format!("{collection}/")));
        doc.doc_type = doc_type.to_owned();
        doc.title = title.clone();
        doc.tags = tags.clone();
        doc.status = match i % 15 {
            0 => Status::Draft,
            1 => Status::Deprecated,
            _ => Status::Stable,
        };

        let mut chunk = samples::chunk(&id, 0, &title, &body, access);
        chunk.tags = tags;
        chunk.aliases = vec![format!("alias-{:03}", i % 200)];
        chunk.doc_type = doc_type.to_owned();
        chunk.status = match doc.status {
            Status::Draft => "draft",
            Status::Deprecated => "deprecated",
            Status::Stable => "stable",
        }
        .to_owned();
        out.push((doc, chunk));
    }
    out
}

fn build_seeded_memories(rng: &mut Pcg32) -> Vec<MemoryWrite> {
    let mut out = Vec::with_capacity(MEMORY_COUNT);
    for i in 0..MEMORY_COUNT {
        // Keep one principal and one authority per `MEMORY_BATCH_SIZE` batch, as `MemoryStore::write`
        // requires every entry in a batch to share one principal and one authority.
        let batch_idx = i / MEMORY_BATCH_SIZE;
        let owner = MEMORY_OWNERS[batch_idx % MEMORY_OWNERS.len()];
        let (access, subject, text): (&[&str], String, String) = match i {
            // Explicit >32-token FTS5 snippet-parity records (crossing phrase, late match,
            // and mid-document sentence-start bonus) verified directly against SQLite FTS5.
            0 => {
                let mut words = Vec::with_capacity(80);
                words.extend(std::iter::repeat_n("pad", 40));
                words.extend(std::iter::repeat_n("red", 35));
                words.extend(std::iter::repeat_n("end", 5));
                (
                    &["space"][..],
                    "long crossing phrase snippet parity".to_owned(),
                    words.join(" "),
                )
            }
            1 => {
                let words: Vec<String> = (0..40)
                    .map(|idx| {
                        if idx == 35 {
                            "solsticebeacon".to_owned()
                        } else {
                            format!("tailword{idx:02}")
                        }
                    })
                    .collect();
                (
                    &["space"][..],
                    "long late match snippet parity".to_owned(),
                    words.join(" "),
                )
            }
            2 => {
                let mut words = Vec::with_capacity(50);
                for idx in 0..16 {
                    words.push(format!("lead{idx:02}"));
                }
                words[15].push('.');
                for idx in 16..34 {
                    if idx == 24 {
                        words.push("sentencebeacon".to_owned());
                    } else {
                        words.push(format!("mid{idx:02}"));
                    }
                }
                words[33].push('.');
                for idx in 34..50 {
                    words.push(format!("post{idx:02}"));
                }
                (
                    &["space"][..],
                    "long sentence bonus snippet parity".to_owned(),
                    words.join(" "),
                )
            }
            _ => {
                let access = ACCESS_BUCKETS[rng.index(ACCESS_BUCKETS.len())];
                let w1 = pick_word(rng);
                let w2 = pick_word(rng);
                let w3 = pick_word(rng);
                let w4 = pick_word(rng);
                let subject = match i % 10 {
                    0 => format!("Ünïcödé {w1} {i}"),
                    1 => format!("日本語 {w1} {i}"),
                    2 => format!("Cafe\u{0301} {w1} {i}"),
                    3 => format!("MixedSubject {w1} {i}"),
                    _ => format!("{w1} {w2} note {i}"),
                };
                let text = format!(
                    "Memory {i} notes {w1} {w2} alongside {w3} and {w4} for cohort-{:02}.",
                    i % 40
                );
                (access, subject, text)
            }
        };
        let mut entry = samples::memory_entry(i as u64 + 1, owner, access, &subject, &text);
        entry.class = match i % 3 {
            0 => MemoryClass::Episodic,
            1 => MemoryClass::Semantic,
            _ => MemoryClass::Procedural,
        };
        // Coprime with `MEMORY_OWNERS.len()` (5) so `Authority::Person` spans every owner.
        if batch_idx.is_multiple_of(7) {
            samples::set_authority(&mut entry, Authority::Person);
        }
        entry.tags = vec![TAGS[rng.index(TAGS.len())].to_owned()];
        entry.scope = MemoryScope {
            space: umbel_store::conformance::SPACE.to_owned(),
            project: Some(format!("proj-{}", i % 8)),
            principal: owner.to_owned(),
            agent: Some(Actor {
                kind: ActorKind::Agent,
                id: Some(format!("agent-{}", i % 4)),
                label: None,
                on_behalf_of: None,
            }),
            session: None,
        };
        entry.valid_from = samples::MEMORY_AT + (i as i64) * 10;
        samples::agree(&mut entry);
        out.push(entry);
    }
    out
}

fn collect_all_doc_ids(store: &dyn DocumentStore, reader: &ReaderFilter) -> Vec<String> {
    let mut ids = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let page = store
            .list_documents(
                &ListQuery {
                    collection: None,
                    prefix: None,
                    doc_type: None,
                    after: after.clone(),
                    limit: 500,
                },
                reader,
            )
            .expect("list_documents");
        ids.extend(page.items.into_iter().map(|m| m.id));
        match page.next {
            Some(next) => after = Some(next),
            None => break,
        }
    }
    ids
}

#[derive(Debug, PartialEq)]
struct NormalizedHit {
    doc: String,
    ordinal: u32,
    score4: f64,
    snippet: Option<String>,
}

fn normalize_hits(hits: Vec<ChunkHit>) -> Vec<NormalizedHit> {
    hits.into_iter()
        .map(|h| NormalizedHit {
            doc: h.doc,
            ordinal: h.ordinal,
            score4: round4(f64::from(h.score)),
            snippet: h.snippet,
        })
        .collect()
}

fn build_knowledge_queries(rng: &mut Pcg32, count: usize) -> Vec<(usize, IndexQuery)> {
    let mut out = Vec::with_capacity(count);
    for q in 0..count {
        let reader_idx = q % READERS.len();
        let w1 = pick_word(rng);
        let w2 = pick_word(rng);
        let text = match q % 7 {
            0 => w1.to_owned(),
            1 => format!("{w1} {w2}"),
            2 => format!("\"{w1} {w2}\""),
            3 => format!("title:{w1}"),
            4 => format!("body:{w1}"),
            5 => {
                // Prefix query (4 ASCII letters).
                let ascii = VOCAB[rng.index(30)];
                format!("{}*", &ascii[..ascii.len().min(4)])
            }
            _ => format!("topic-{:03}", rng.index(110)), // includes 10 unanswerable topics
        };
        let filters = match q % 8 {
            0 => IndexFilters {
                collection: Some(COLLECTIONS[rng.index(COLLECTIONS.len())].to_owned()),
                ..IndexFilters::default()
            },
            1 => IndexFilters {
                doc_type: Some(DOC_TYPES[rng.index(DOC_TYPES.len())].to_owned()),
                ..IndexFilters::default()
            },
            2 => IndexFilters {
                tags: vec![TAGS[rng.index(TAGS.len())].to_owned()],
                ..IndexFilters::default()
            },
            _ => IndexFilters::default(),
        };
        out.push((
            reader_idx,
            IndexQuery {
                text,
                filters,
                limit: 10,
            },
        ));
    }
    out
}

fn build_memory_queries(rng: &mut Pcg32, count: usize) -> Vec<(usize, RecallQuery)> {
    let mut out = Vec::with_capacity(count + 3);
    let now = samples::MEMORY_AT + (MEMORY_COUNT as i64) * 10 + 100_000;

    // Targeted >32-token FTS5 snippet-parity queries (crossing 35-token phrase, late match,
    // and mid-document sentence-start bonus) run on reader 0 (`everyone`, who reads `space`).
    let crossing_phrase = format!("\"{}\"", vec!["red"; 35].join(" "));
    for raw in [crossing_phrase.as_str(), "solsticebeacon", "sentencebeacon"] {
        let query = MemoryQuery::parse(raw).expect("valid long-snippet query");
        out.push((
            0,
            RecallQuery {
                query,
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                push: None,
                as_of: AsOf::at(now),
                flags: ReadFlags::at(now),
                limit: 10,
            },
        ));
    }

    let mut forms_by_reader: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); READERS.len()];
    for q in 0..count {
        let reader_idx = q % READERS.len();
        // Cycle query forms independently of `reader_idx` so every reader exercises all 5 forms.
        let form = (q / READERS.len()) % 5;
        forms_by_reader[reader_idx].insert(form);
        let w1 = pick_word(rng);
        let w2 = pick_word(rng);
        let query_text = match form {
            0 => w1.to_owned(),
            1 => format!("{w1} {w2}"),
            2 => format!("\"{w1} {w2}\""),
            3 => {
                let ascii = VOCAB[rng.index(30)];
                format!("{}*", &ascii[..ascii.len().min(4)])
            }
            _ => format!("cohort-{:02}", rng.index(45)),
        };
        let query = MemoryQuery::parse(&query_text).expect("valid seeded memory query");
        let scope = if q.is_multiple_of(6) {
            ScopeQuery {
                project: ProjectMatch::Exact(format!("proj-{}", rng.index(8))),
                principal: None,
                equivalents: Vec::new(),
                agent: None,
                session: None,
            }
        } else {
            ScopeQuery::default()
        };
        let tags = if q.is_multiple_of(4) {
            vec![TAGS[rng.index(TAGS.len())].to_owned()]
        } else {
            Vec::new()
        };
        let rq = RecallQuery {
            query,
            scope,
            classes: Vec::new(),
            tags,
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags: ReadFlags::at(now),
            limit: 10,
        };
        out.push((reader_idx, rq));
    }
    if count >= READERS.len() * 5 {
        for (idx, forms) in forms_by_reader.iter().enumerate() {
            assert_eq!(
                forms.len(),
                5,
                "reader `{}` must exercise all 5 memory query forms, got {forms:?}",
                READERS[idx].name
            );
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn assert_queries_equal(
    phase: &str,
    emb_docs: &dyn DocumentStore,
    pg_docs: &dyn DocumentStore,
    emb_index: &dyn SearchIndex,
    pg_index: &dyn SearchIndex,
    emb_mem: &dyn MemoryStore,
    pg_mem: &dyn MemoryStore,
    knowledge_queries: &[(usize, IndexQuery)],
    memory_queries: &[(usize, RecallQuery)],
) {
    let filters: Vec<ReaderFilter> = READERS.iter().map(reader_filter).collect();

    // 1. UTF-8 byte-ordered document listing across all 5 readers (catches any collation drift).
    for (idx, filter) in filters.iter().enumerate() {
        let emb_ids = collect_all_doc_ids(emb_docs, filter);
        let pg_ids = collect_all_doc_ids(pg_docs, filter);
        assert_eq!(
            pg_ids, emb_ids,
            "{phase}: document listing byte order diverged for reader `{}`",
            READERS[idx].name
        );
    }

    // 2. Knowledge search: identical doc/chunk ids, scores to 4 decimal places, and snippets.
    let k_started = Instant::now();
    let mut k_non_empty = 0usize;
    for (q_idx, (reader_idx, query)) in knowledge_queries.iter().enumerate() {
        let filter = &filters[*reader_idx];
        let emb_hits = normalize_hits(emb_index.search(query, filter).expect("embedded search"));
        let pg_hits = normalize_hits(pg_index.search(query, filter).expect("postgres search"));
        if !emb_hits.is_empty() {
            k_non_empty += 1;
        }
        assert_eq!(
            pg_hits, emb_hits,
            "{phase}: knowledge search diverged at query #{q_idx} (reader `{}`, text `{}`)",
            READERS[*reader_idx].name, query.text
        );
    }
    assert!(
        k_non_empty > 0,
        "{phase}: knowledge queries matched nothing"
    );
    let k_secs = k_started.elapsed().as_secs_f64();

    // 3. Memory recall: identical recall order (rank, id, version, snippet, total).
    let m_started = Instant::now();
    let mut m_non_empty = 0usize;
    for (q_idx, (reader_idx, query)) in memory_queries.iter().enumerate() {
        let filter = &filters[*reader_idx];
        let emb_page = emb_mem.recall(query, filter).expect("embedded recall");
        let pg_page = pg_mem.recall(query, filter).expect("postgres recall");
        if !emb_page.hits.is_empty() {
            m_non_empty += 1;
        }
        if q_idx < 3 {
            let expected_id = samples::memory_id(q_idx as u64 + 1);
            assert!(
                emb_page.hits.iter().any(|h| h.record.id == expected_id),
                "{phase}: targeted over-32-token query #{q_idx} did not return planted record `{expected_id}` on embedded"
            );
            assert!(
                pg_page.hits.iter().any(|h| h.record.id == expected_id),
                "{phase}: targeted over-32-token query #{q_idx} did not return planted record `{expected_id}` on postgres"
            );
        }
        let emb_order: Vec<(u32, String, u32, String)> = emb_page
            .hits
            .iter()
            .map(|h| {
                (
                    h.rank,
                    h.record.id.clone(),
                    h.record.record_version,
                    h.snippet.clone(),
                )
            })
            .collect();
        let pg_order: Vec<(u32, String, u32, String)> = pg_page
            .hits
            .iter()
            .map(|h| {
                (
                    h.rank,
                    h.record.id.clone(),
                    h.record.record_version,
                    h.snippet.clone(),
                )
            })
            .collect();
        assert_eq!(
            pg_page.unreadable, emb_page.unreadable,
            "{phase}: memory recall unreadable flag diverged at query #{q_idx} (reader `{}`)",
            READERS[*reader_idx].name
        );
        assert_eq!(
            pg_order, emb_order,
            "{phase}: memory recall order/snippet diverged at query #{q_idx} (reader `{}`)",
            READERS[*reader_idx].name
        );
    }
    assert!(m_non_empty > 0, "{phase}: memory recall matched nothing");
    let m_secs = m_started.elapsed().as_secs_f64();

    println!(
        "differential [{phase}]: {} knowledge queries ({k_non_empty} non-empty) in {k_secs:.2}s; \
         {} memory recalls ({m_non_empty} non-empty) in {m_secs:.2}s",
        knowledge_queries.len(),
        memory_queries.len()
    );
}

#[test]
fn differential_corpus_and_queries_match_embedded_including_mid_rotation() {
    let started = Instant::now();
    let full_recall = std::env::var("UMBEL_DIFFERENTIAL_FULL_RECALL")
        .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let memory_query_count = if full_recall {
        FULL_MEMORY_RECALL_QUERIES
    } else {
        DEFAULT_MEMORY_RECALL_QUERIES
    };

    let mut rng = Pcg32::new(DIFFERENTIAL_SEED, 1);
    let docs_and_chunks = build_seeded_documents(&mut rng);
    let memories = build_seeded_memories(&mut rng);
    let knowledge_queries = build_knowledge_queries(&mut rng, KNOWLEDGE_QUERY_COUNT);
    let memory_queries = build_memory_queries(&mut rng, memory_query_count);

    // Embedded stores.
    let emb_dir = tempfile::tempdir().expect("embedded dir");
    let opts = StoreOptions::default();
    let emb_docs = SqliteStore::open(emb_dir.path(), "main", opts).expect("emb docs");
    let emb_index = TantivyIndex::open(emb_dir.path(), "main", opts).expect("emb index");
    let emb_mem = SqliteMemoryStore::open(emb_dir.path(), "main", opts).expect("emb mem");

    // PostgreSQL stores.
    let pg_env = PgTestEnv::start();
    let pg_cache = tempfile::tempdir().expect("pg cache");
    let pg_ctx = pg_env.provision_space("main", pg_cache.path());
    let pg_docs = PgDocumentStore::new(pg_ctx.clone());
    let pg_index =
        PgIndex::open(pg_ctx.clone(), pg_cache.path(), Duration::from_secs(5)).expect("pg index");
    let pg_mem = PgMemoryStore::new(pg_ctx.clone());

    // Load 2,000 documents and index identically into both backends.
    let load_docs_started = Instant::now();
    let mut emb_writer = emb_index.writer().expect("emb index writer");
    let mut pg_writer = pg_index.writer().expect("pg index writer");
    for (doc, chunk) in &docs_and_chunks {
        let emb_meta = emb_docs
            .put_document(doc.clone(), Expect::Absent)
            .expect("emb put_document");
        let pg_meta = pg_docs
            .put_document(doc.clone(), Expect::Absent)
            .expect("pg put_document");
        assert_eq!(pg_meta.rev, emb_meta.rev);
        emb_writer
            .replace(&chunk.doc, vec![chunk.clone()])
            .expect("emb replace");
        pg_writer
            .replace(&chunk.doc, vec![chunk.clone()])
            .expect("pg replace");
    }
    let head = emb_docs.head().expect("emb head");
    assert_eq!(pg_docs.head().expect("pg head"), head);
    emb_writer.commit(head).expect("emb index commit");
    pg_writer.commit(head).expect("pg index commit");
    println!(
        "differential: loaded & indexed {DOC_COUNT} documents in {:.2}s",
        load_docs_started.elapsed().as_secs_f64()
    );

    // Load 5,000 memory records in batches of 100 into both backends.
    let load_mem_started = Instant::now();
    for (batch_idx, chunk) in memories.chunks(MEMORY_BATCH_SIZE).enumerate() {
        let recorded_at = samples::MEMORY_AT + (batch_idx as i64) * 1000;
        let batch = samples::memory_batch(recorded_at, chunk.to_vec());
        let emb_r = emb_mem.write(batch.clone()).expect("emb mem write");
        let pg_r = pg_mem.write(batch).expect("pg mem write");
        assert_eq!(pg_r.entries.len(), emb_r.entries.len());
    }
    assert_eq!(
        emb_mem.head().expect("emb mem head"),
        pg_mem.head().expect("pg mem head")
    );
    println!(
        "differential: loaded {MEMORY_COUNT} memory records in {:.2}s",
        load_mem_started.elapsed().as_secs_f64()
    );

    // Pass 1: Clean epoch 1.
    assert_queries_equal(
        "clean-epoch-1",
        &emb_docs,
        &pg_docs,
        &emb_index,
        &pg_index,
        &emb_mem,
        &pg_mem,
        &knowledge_queries,
        &memory_queries,
    );

    // Pass 2: Active PostgreSQL epoch rotation.
    // First split `documents` across epochs 1 and 2 (`4 * 256 = 1,024` of 2,000 docs moved),
    // then advance past `documents`/`changes`/`index_*` into the middle of `memory_*` so both
    // split-epoch document reads and split-epoch memory recalls are verified against embedded.
    let rot_started = Instant::now();
    let ep2 = pg_ctx.key_admin().begin_epoch_now().expect("begin epoch 2");
    assert_eq!(ep2, 2);
    let mut rotated_docs = 0u64;
    for _ in 0..4 {
        let step = pg_ctx
            .key_admin()
            .rotate_step(256)
            .expect("rotate_step docs");
        rotated_docs += step.rotated_rows;
        assert!(!step.completed, "rotation should still be mid-documents");
    }
    assert!(rotated_docs > 0, "document rotation must advance");
    assert_eq!(
        distinct_epochs(&pg_ctx, "documents"),
        vec![1, 2],
        "documents must actually span epochs 1 and 2 during split-docs differential pass"
    );
    assert_queries_equal(
        "mid-rotation-split-docs",
        &emb_docs,
        &pg_docs,
        &emb_index,
        &pg_index,
        &emb_mem,
        &pg_mem,
        &knowledge_queries,
        &memory_queries[..memory_queries.len().min(10)],
    );

    // Advance rotation cleanly through remaining `documents` and `changes` into `index_files`
    // so `index_files` genuinely spans epochs `[1, 2]`, then verify cold-cache split-index
    // reads match embedded identically before continuing into split `memory_keys`.
    let mut rotated_more = 0u64;
    for table in ["documents", "changes"] {
        loop {
            let rem = count_epoch(&pg_ctx, table, 1);
            if rem == 0 {
                break;
            }
            let batch = u32::try_from(rem.min(256)).expect("batch fits u32");
            let step = pg_ctx
                .key_admin()
                .rotate_step(batch)
                .expect("rotate_step finish table");
            rotated_more += step.rotated_rows;
            assert!(!step.completed, "rotation completed before index_files");
        }
    }
    for _ in 0..16 {
        if distinct_epochs(&pg_ctx, "index_files") == vec![1, 2] {
            break;
        }
        let step = pg_ctx
            .key_admin()
            .rotate_step(1)
            .expect("rotate_step split index_files");
        rotated_more += step.rotated_rows;
        assert!(
            !step.completed,
            "rotation completed before splitting index_files"
        );
    }
    assert_eq!(
        distinct_epochs(&pg_ctx, "index_files"),
        vec![1, 2],
        "index_files must span epochs 1 and 2 during split-index differential pass"
    );
    {
        // Fresh empty cache forces cold portal-streamed segment reads across both epochs.
        let cold_cache = tempfile::tempdir().expect("cold split-index cache");
        let cold_ctx = pg_ctx.clone().with_index_cache_root(cold_cache.path());
        let cold_pg_index = PgIndex::open(cold_ctx, cold_cache.path(), Duration::from_secs(5))
            .expect("open cold split-index PgIndex");
        assert_queries_equal(
            "mid-rotation-split-index",
            &emb_docs,
            &pg_docs,
            &emb_index,
            &cold_pg_index,
            &emb_mem,
            &pg_mem,
            &knowledge_queries,
            &memory_queries[..memory_queries.len().min(3)],
        );
    }

    // Advance rotation across remaining index rows and partway through memory units.
    let mut completed = false;
    for _ in 0..10 {
        let step = pg_ctx
            .key_admin()
            .rotate_step(256)
            .expect("rotate_step into memory");
        rotated_more += step.rotated_rows;
        completed = step.completed;
        if completed || distinct_epochs(&pg_ctx, "memory_keys") == vec![1, 2] {
            break;
        }
    }
    assert!(
        rotated_more > 0 && !completed,
        "rotation must advance partway into memory rows without completing (rotated_more={rotated_more}, completed={completed})"
    );
    assert_eq!(
        distinct_epochs(&pg_ctx, "memory_keys"),
        vec![1, 2],
        "memory_keys must actually span epochs 1 and 2 during split-memory differential pass"
    );
    println!(
        "differential: partial rotation moved {} rows (docs+changes+index+memory) to epoch 2 in {:.2}s",
        rotated_docs + rotated_more,
        rot_started.elapsed().as_secs_f64()
    );

    assert_queries_equal(
        "mid-rotation-split-memory",
        &emb_docs,
        &pg_docs,
        &emb_index,
        &pg_index,
        &emb_mem,
        &pg_mem,
        &knowledge_queries,
        &memory_queries,
    );

    // Verify `check()` passes cleanly mid-rotation.
    let pg_admin = PgSpaceAdmin::new(pg_ctx.clone()).with_index(Arc::new(pg_index));
    let check = pg_admin.check().expect("check mid-rotation");
    assert!(check.healthy(), "mid-rotation check failed: {check:?}");

    println!(
        "differential corpus total: {:.2}s (PG {})",
        started.elapsed().as_secs_f64(),
        pg_env
            .content_pool
            .probe_server_info()
            .expect("server info")
            .version
    );
}

// ================================================================================================
// Knowledge Eval Gate Differential (`knowledge-eval` on embedded vs PostgreSQL)
// ================================================================================================

struct EvalSpace {
    documents: Arc<dyn DocumentStore>,
    graph: Arc<dyn GraphStore>,
    index: Arc<dyn SearchIndex>,
    collections: Vec<CollectionInfo>,
    eval_files: BTreeMap<String, Vec<u8>>,
}

struct EvalHost {
    spaces: Arc<BTreeMap<String, EvalSpace>>,
    ranking_toml: Arc<Vec<u8>>,
    reader: ReaderFilter,
    tokens: Vec<String>,
}

fn map_store_err(err: StoreError) -> HostError {
    match err {
        StoreError::Invalid(m) => HostError::Invalid(m),
        StoreError::NotFound => HostError::NotFound("not found".to_owned()),
        StoreError::Conflict { current } => HostError::Conflict { current },
        StoreError::Busy => HostError::Busy("busy".to_owned()),
        StoreError::Corrupt(m) => HostError::Corrupt(m),
        other => HostError::Io(other.to_string()),
    }
}

impl EvalHost {
    fn space(&self, name: &str) -> Result<&EvalSpace, HostError> {
        self.spaces
            .get(name)
            .ok_or_else(|| HostError::NotFound(format!("unknown space `{name}`")))
    }

    fn tokens_for_principal(principal: &str) -> Vec<String> {
        let mut tokens = vec!["space".to_owned(), format!("principal:{principal}")];
        if principal == "human:local" || principal == MEMBER {
            tokens.push("group:restricted".to_owned());
        }
        tokens.sort();
        tokens
    }
}

impl ConfigServices for EvalHost {
    fn config(&self) -> Result<Value, HostError> {
        Ok(json!({}))
    }
}
impl LogServices for EvalHost {}
impl EventServices for EvalHost {}
impl ClockServices for EvalHost {
    fn now_ms(&self) -> Result<i64, HostError> {
        Ok(1_793_527_200_000)
    }
}
impl RandomServices for EvalHost {}
impl ContentWriteServices for EvalHost {}
impl DocumentWriteServices for EvalHost {}
impl RecordServices for EvalHost {}
impl RecordWriteServices for EvalHost {}
impl MemoryServices for EvalHost {}
impl MemoryWriteServices for EvalHost {}

impl PackServices for EvalHost {
    fn pack_list(&self, pack: &str) -> Result<Vec<String>, HostError> {
        if pack == "ranking" {
            Ok(vec!["data/ranking.toml".to_owned()])
        } else {
            Err(HostError::NotFound(format!("unknown pack `{pack}`")))
        }
    }

    fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
        if pack == "ranking" && path == "data/ranking.toml" {
            Ok((*self.ranking_toml).clone())
        } else {
            Err(HostError::NotFound(format!(
                "unknown pack file `{pack}/{path}`"
            )))
        }
    }
}

impl ContentServices for EvalHost {
    fn content_collections(&self, space: &str) -> Result<Vec<CollectionInfo>, HostError> {
        Ok(self.space(space)?.collections.clone())
    }

    fn content_read(
        &self,
        space: &str,
        collection: &str,
        path: &str,
    ) -> Result<Vec<u8>, HostError> {
        let key = format!("{collection}/{path}");
        self.space(space)?
            .eval_files
            .get(&key)
            .cloned()
            .ok_or_else(|| HostError::NotFound(format!("no file `{space}/{key}`")))
    }
}

impl DocumentServices for EvalHost {
    fn doc_get(&self, space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.space(space)?
            .documents
            .get_document(id, &self.reader)
            .map_err(map_store_err)
    }

    fn doc_list(&self, space: &str, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
        self.space(space)?
            .documents
            .list_documents(query, &self.reader)
            .map_err(map_store_err)
    }

    fn doc_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, HostError> {
        self.space(space)?
            .documents
            .changes(after, limit, &self.reader, trace)
            .map_err(map_store_err)
    }

    fn doc_position(&self, _space: &str, rev: Rev) -> Result<Value, HostError> {
        Ok(json!(rev))
    }

    fn doc_position_of(&self, _space: &str, value: &Value) -> Result<Rev, HostError> {
        value
            .as_u64()
            .ok_or_else(|| HostError::Invalid("expected numeric rev".to_owned()))
    }

    fn reader_tokens(&self, _space: &str) -> Result<Vec<String>, HostError> {
        Ok(self.tokens.clone())
    }

    fn readable_collections(&self, space: &str) -> Result<Vec<CollectionMeta>, HostError> {
        Ok(self
            .space(space)?
            .collections
            .iter()
            .map(|c| CollectionMeta {
                id: c.id.clone(),
                kind: c.kind.clone(),
                access: c.access.clone(),
                sensitivity: c.sensitivity.clone(),
            })
            .collect())
    }
}

impl IndexServices for EvalHost {
    fn index_search(&self, space: &str, query: &IndexQuery) -> Result<Vec<ChunkHit>, HostError> {
        self.space(space)?
            .index
            .search(query, &self.reader)
            .map_err(map_store_err)
    }

    fn index_chunks(&self, space: &str, doc: &str) -> Result<Vec<IndexChunk>, HostError> {
        self.space(space)?
            .index
            .chunks(doc, &self.reader)
            .map_err(map_store_err)
    }

    fn index_applied(&self, space: &str) -> Result<Rev, HostError> {
        self.space(space)?.index.applied().map_err(map_store_err)
    }
}

impl IndexWriteServices for EvalHost {
    fn index_writer(&self, space: &str) -> Result<Box<dyn IndexWriterSession>, HostError> {
        self.space(space)?.index.writer().map_err(map_store_err)
    }
}

impl GraphServices for EvalHost {
    fn graph_neighbors(
        &self,
        space: &str,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.space(space)?
            .graph
            .neighbors(node, kinds, direction, limit, &self.reader)
            .map_err(map_store_err)
    }

    fn graph_nodes(&self, space: &str, ids: &[String]) -> Result<Vec<Node>, HostError> {
        self.space(space)?
            .graph
            .nodes(ids, &self.reader)
            .map_err(map_store_err)
    }

    fn graph_edges(
        &self,
        space: &str,
        kind: &str,
        after: Option<&EdgeKey>,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.space(space)?
            .graph
            .edges_of_kind(kind, limit, after, &self.reader)
            .map_err(map_store_err)
    }

    fn graph_subgraph(&self, space: &str) -> Result<Subgraph, HostError> {
        self.space(space)?
            .graph
            .subgraph(&self.reader)
            .map_err(map_store_err)
    }

    fn graph_applied(&self, space: &str) -> Result<Rev, HostError> {
        self.space(space)?.graph.applied().map_err(map_store_err)
    }
}

impl GraphWriteServices for EvalHost {
    fn graph_apply(&self, space: &str, batch: GraphBatch, applied: Rev) -> Result<(), HostError> {
        self.space(space)?
            .graph
            .apply(batch, applied)
            .map_err(map_store_err)
    }
}

impl DeriveServices for EvalHost {
    fn derive_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<Change>, HostError> {
        self.space(space)?
            .documents
            .changes(after, limit, &ReaderFilter::derivation(), None)
            .map_err(map_store_err)
    }

    fn derive_document(&self, space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.space(space)?
            .documents
            .get_document(id, &ReaderFilter::derivation())
            .map_err(map_store_err)
    }

    fn derive_head(&self, space: &str) -> Result<Rev, HostError> {
        self.space(space)?.documents.head().map_err(map_store_err)
    }
}

impl MaintenanceServices for EvalHost {
    fn checkpoint(&self, _space: &str) -> Result<(), HostError> {
        Ok(())
    }
}

impl ReaderServices for EvalHost {
    fn as_reader(&self, principal: &str) -> Result<Reader, HostError> {
        let tokens = Self::tokens_for_principal(principal);
        let reader = ReaderFilter::tokens(tokens.clone()).expect("principal reader filter");
        Ok(Reader::new(Box::new(EvalHost {
            spaces: Arc::clone(&self.spaces),
            ranking_toml: Arc::clone(&self.ranking_toml),
            reader,
            tokens,
        })))
    }
}

fn eval_collections_for(space: &str) -> Vec<CollectionInfo> {
    let col = |id: &str, kind: &str| CollectionInfo {
        id: id.to_owned(),
        kind: kind.to_owned(),
        include: if kind == "code" {
            vec!["**/*.rs".to_owned(), "**/*.py".to_owned()]
        } else {
            vec!["**/*.md".to_owned()]
        },
        exclude: Vec::new(),
        access: vec!["space".to_owned()],
        sensitivity: "internal".to_owned(),
        default_type: if kind == "code" { "code" } else { "note" }.to_owned(),
        strict: false,
        max_file_bytes: 1_048_576,
        source: "files".to_owned(),
    };
    match space {
        "alpha" => vec![
            col("handbook", "markdown"),
            col("runbooks", "markdown"),
            col("code", "code"),
            col("eval", "markdown"),
        ],
        "beta" => vec![col("notes", "markdown")],
        _ => Vec::new(),
    }
}

fn fixture_file_to_doc(
    space: &str,
    collection: &str,
    rel_path: &str,
    kind: OkfKind,
    bytes: &[u8],
) -> DocumentWrite {
    let default_type = if kind == OkfKind::Code {
        "code"
    } else {
        "note"
    };
    let analysis =
        okf_analyze(&Ingest::new(bytes, rel_path, kind, default_type)).expect("okf analyze");
    let id = okf_doc_id(collection, rel_path, kind).expect("valid fixture doc id");
    let tokens = match &analysis.access {
        umbel_okf::frontmatter::Declared::Set(list) => list.clone(),
        umbel_okf::frontmatter::Declared::Absent => vec!["space".to_owned()],
        other => panic!(
            "fixture `{space}/{collection}/{rel_path}` has unexpected access declaration: {other:?}"
        ),
    };
    let access = AccessSet::new(tokens).expect("access set");
    let sensitivity = analysis.sensitivity.unwrap_or(Sensitivity::Internal);
    let hash = ContentHash::of(bytes);
    let envelope = Envelope {
        version: 1,
        origin: Origin::DocumentDerived,
        space: space.to_owned(),
        plugin: Some("sources".to_owned()),
        agent: None,
        principal: Some("human:local".to_owned()),
        session: None,
        trace_id: Some("trace-eval".to_owned()),
        observed_at: "2026-11-01T10:00:00.000Z".to_owned(),
        valid_from: None,
        valid_until: None,
        confidence: None,
        authority: None,
        sources: Some(vec![Source {
            resource: format!("/{collection}/{rel_path}"),
            id: None,
            title: None,
            author: None,
            last_modified: None,
        }]),
        generated: analysis.generated,
        content_hash: Some(hash.to_string()),
        derived_from: None,
        access: access.tokens().to_vec(),
        sensitivity: Some(sensitivity),
        redactions: None,
        constraints: None,
        confirmation: None,
        delegation_chain: None,
    };
    DocumentWrite {
        version: 1,
        id,
        space: space.to_owned(),
        collection: collection.to_owned(),
        path: rel_path.to_owned(),
        envelope,
        content_hash: hash,
        size: bytes.len() as u64,
        bytes: bytes.to_vec(),
        frontmatter: analysis.frontmatter,
        doc_type: analysis.doc_type,
        title: analysis.title,
        description: analysis.description,
        tags: analysis.tags,
        aliases: analysis.aliases,
        owners: analysis.owners,
        status: analysis.status,
        stale_after: analysis.stale_after,
        superseded_by: analysis.superseded_by,
        verification: analysis.verification,
        access,
        sensitivity,
        flags: analysis.flags.into_iter().collect(),
        lines: analysis.lines,
    }
}

fn run_knowledge_index_and_eval(spaces: Arc<BTreeMap<String, EvalSpace>>) -> Value {
    let ranking_toml = Arc::new(
        include_bytes!("../../../plugins/knowledge/packs/ranking/data/ranking.toml").to_vec(),
    );
    let plugin = umbel_plugin_knowledge::plugin();
    let tokens = EvalHost::tokens_for_principal("human:local");
    let reader = ReaderFilter::tokens(tokens.clone()).expect("local reader");

    for space in ["alpha", "beta"] {
        let host = EvalHost {
            spaces: Arc::clone(&spaces),
            ranking_toml: Arc::clone(&ranking_toml),
            reader: reader.clone(),
            tokens: tokens.clone(),
        };
        let mut cx = Cx::new(
            CallContext {
                command: "knowledge-index".to_owned(),
                trace_id: "trace-eval-index".to_owned(),
                space: Some(space.to_owned()),
                spaces: vec![space.to_owned()],
                actor_kind: "human".to_owned(),
                actor_id: Some("local".to_owned()),
                interface: "cli".to_owned(),
                person: true,
                ..CallContext::default()
            },
            host,
        );
        let res = plugin.handle("knowledge-index", json!({ "rebuild": true }), &mut cx);
        let val = res.as_value();
        assert_eq!(
            val["success"], true,
            "knowledge-index ({space}) failed: {val}"
        );
    }

    run_knowledge_eval_only(spaces)
}

fn run_knowledge_eval_only(spaces: Arc<BTreeMap<String, EvalSpace>>) -> Value {
    let ranking_toml = Arc::new(
        include_bytes!("../../../plugins/knowledge/packs/ranking/data/ranking.toml").to_vec(),
    );
    let plugin = umbel_plugin_knowledge::plugin();
    let tokens = EvalHost::tokens_for_principal("human:local");
    let reader = ReaderFilter::tokens(tokens.clone()).expect("local reader");
    let host = EvalHost {
        spaces,
        ranking_toml,
        reader,
        tokens,
    };
    let mut cx = Cx::new(
        CallContext {
            command: "knowledge-eval".to_owned(),
            trace_id: "trace-eval-run".to_owned(),
            space: Some("alpha".to_owned()),
            spaces: vec!["alpha".to_owned(), "beta".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("local".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        },
        host,
    );
    let res = plugin.handle(
        "knowledge-eval",
        json!({ "spaces": ["alpha", "beta"] }),
        &mut cx,
    );
    let val = res.as_value();
    assert_eq!(val["success"], true, "knowledge-eval failed: {val}");
    val["data"].clone()
}

fn stable_eval_report(report: &Value) -> Value {
    let mut copy = report.clone();
    copy.as_object_mut()
        .expect("report object")
        .remove("latency");
    copy
}

#[test]
fn differential_knowledge_eval_reports_are_equal_and_pass_gate() {
    let started = Instant::now();
    let fixture = fixture::build(DEFAULT_SEED);

    // Prepare both backends for `alpha` and `beta`.
    let emb_alpha_dir = tempfile::tempdir().expect("emb alpha dir");
    let emb_beta_dir = tempfile::tempdir().expect("emb beta dir");
    let opts = StoreOptions::default();

    let emb_alpha_docs = Arc::new(SqliteStore::open(emb_alpha_dir.path(), "alpha", opts).unwrap());
    let emb_alpha_index =
        Arc::new(TantivyIndex::open(emb_alpha_dir.path(), "alpha", opts).unwrap());
    let emb_beta_docs = Arc::new(SqliteStore::open(emb_beta_dir.path(), "beta", opts).unwrap());
    let emb_beta_index = Arc::new(TantivyIndex::open(emb_beta_dir.path(), "beta", opts).unwrap());

    let pg_env = PgTestEnv::start();
    let pg_alpha_cache = tempfile::tempdir().expect("pg alpha cache");
    let pg_beta_cache = tempfile::tempdir().expect("pg beta cache");
    let pg_alpha_ctx = pg_env.provision_space("alpha", pg_alpha_cache.path());
    let pg_beta_ctx = pg_env.provision_space("beta", pg_beta_cache.path());

    let pg_alpha_docs = Arc::new(PgDocumentStore::new(pg_alpha_ctx.clone()));
    let pg_alpha_graph = Arc::new(PgGraphStore::new(pg_alpha_ctx.clone()));
    let pg_alpha_index = Arc::new(
        PgIndex::open(
            pg_alpha_ctx.clone(),
            pg_alpha_cache.path(),
            Duration::from_secs(5),
        )
        .unwrap(),
    );
    let pg_beta_docs = Arc::new(PgDocumentStore::new(pg_beta_ctx.clone()));
    let pg_beta_graph = Arc::new(PgGraphStore::new(pg_beta_ctx.clone()));
    let pg_beta_index = Arc::new(
        PgIndex::open(
            pg_beta_ctx.clone(),
            pg_beta_cache.path(),
            Duration::from_secs(5),
        )
        .unwrap(),
    );

    let mut alpha_eval_files = BTreeMap::new();
    let mut loaded_docs = 0usize;
    for file in &fixture.files {
        let Some(rest) = file.path.strip_prefix("spaces/") else {
            continue;
        };
        let Some((space, under_space)) = rest.split_once('/') else {
            continue;
        };
        let Some((collection, rel_path)) = under_space.split_once('/') else {
            continue;
        };
        if collection == "eval" {
            if space == "alpha" {
                alpha_eval_files.insert(format!("{collection}/{rel_path}"), file.bytes.clone());
            }
            continue;
        }
        let kind = if collection == "code" {
            OkfKind::Code
        } else {
            OkfKind::Markdown
        };
        let doc = fixture_file_to_doc(space, collection, rel_path, kind, &file.bytes);
        match space {
            "alpha" => {
                emb_alpha_docs
                    .put_document(doc.clone(), Expect::Absent)
                    .unwrap();
                pg_alpha_docs.put_document(doc, Expect::Absent).unwrap();
            }
            "beta" => {
                emb_beta_docs
                    .put_document(doc.clone(), Expect::Absent)
                    .unwrap();
                pg_beta_docs.put_document(doc, Expect::Absent).unwrap();
            }
            _ => continue,
        }
        loaded_docs += 1;
    }
    assert_eq!(loaded_docs, 1_050, "expected full 1,050-file eval fixture");

    let mut emb_spaces = BTreeMap::new();
    emb_spaces.insert(
        "alpha".to_owned(),
        EvalSpace {
            documents: emb_alpha_docs.clone(),
            graph: emb_alpha_docs,
            index: emb_alpha_index,
            collections: eval_collections_for("alpha"),
            eval_files: alpha_eval_files.clone(),
        },
    );
    emb_spaces.insert(
        "beta".to_owned(),
        EvalSpace {
            documents: emb_beta_docs.clone(),
            graph: emb_beta_docs,
            index: emb_beta_index,
            collections: eval_collections_for("beta"),
            eval_files: BTreeMap::new(),
        },
    );

    let mut pg_spaces = BTreeMap::new();
    pg_spaces.insert(
        "alpha".to_owned(),
        EvalSpace {
            documents: pg_alpha_docs,
            graph: pg_alpha_graph,
            index: pg_alpha_index,
            collections: eval_collections_for("alpha"),
            eval_files: alpha_eval_files,
        },
    );
    pg_spaces.insert(
        "beta".to_owned(),
        EvalSpace {
            documents: pg_beta_docs,
            graph: pg_beta_graph,
            index: pg_beta_index,
            collections: eval_collections_for("beta"),
            eval_files: BTreeMap::new(),
        },
    );

    let emb_spaces = Arc::new(emb_spaces);
    let pg_spaces = Arc::new(pg_spaces);

    let emb_report = run_knowledge_index_and_eval(Arc::clone(&emb_spaces));
    let pg_report = run_knowledge_index_and_eval(Arc::clone(&pg_spaces));

    assert_eq!(
        stable_eval_report(&pg_report),
        stable_eval_report(&emb_report),
        "knowledge-eval reports must be byte-for-byte identical across embedded and PostgreSQL"
    );

    let baseline: Value = serde_json::from_str(include_str!(
        "../../../plugins/knowledge/eval/baseline.json"
    ))
    .expect("parse eval baseline.json");
    assert_eq!(baseline["fixture"]["digest"], fixture.manifest.digest);
    if let Err(failures) = gate::check(&pg_report, Some(&baseline)) {
        panic!(
            "PostgreSQL eval report failed gate:\n{}",
            failures.join("\n")
        );
    }
    assert_eq!(pg_report["queries"]["total"], 220);
    assert_eq!(pg_report["leaks"], 0);

    // Also verify equality mid-rotation on PostgreSQL (`alpha` split across epochs 1 and 2).
    pg_alpha_ctx
        .key_admin()
        .begin_epoch_now()
        .expect("begin epoch 2 on alpha");
    let step = pg_alpha_ctx
        .key_admin()
        .rotate_step(256)
        .expect("partial rotate on alpha");
    assert!(step.rotated_rows > 0 && !step.completed);
    assert_eq!(
        distinct_epochs(&pg_alpha_ctx, "documents"),
        vec![1, 2],
        "alpha documents must span epochs 1 and 2 during mid-rotation eval pass"
    );
    let pg_mid_rot_report = run_knowledge_eval_only(Arc::clone(&pg_spaces));
    assert_eq!(
        stable_eval_report(&pg_mid_rot_report),
        stable_eval_report(&emb_report),
        "mid-rotation PostgreSQL knowledge-eval report must stay identical to embedded"
    );

    // Also rebuild the index (`knowledge-index rebuild=true`) and re-evaluate while `alpha`
    // documents still span epochs 1 and 2, proving mid-rotation derivation reads every epoch.
    let pg_mid_rot_rebuilt_report = run_knowledge_index_and_eval(Arc::clone(&pg_spaces));
    assert_eq!(
        distinct_epochs(&pg_alpha_ctx, "documents"),
        vec![1, 2],
        "alpha documents must still span epochs 1 and 2 after mid-rotation index rebuild"
    );
    assert_eq!(
        stable_eval_report(&pg_mid_rot_rebuilt_report),
        stable_eval_report(&emb_report),
        "mid-rotation rebuilt PostgreSQL knowledge-eval report must stay identical to embedded"
    );

    println!(
        "differential knowledge-eval: 220 queries, overall={} (equal embedded vs PG clean, mid-rotation read & mid-rotation rebuild) in {:.2}s",
        pg_report["metrics"]["overall"],
        started.elapsed().as_secs_f64()
    );
}
