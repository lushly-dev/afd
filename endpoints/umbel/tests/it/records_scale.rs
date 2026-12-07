//! Records host specification step B6 scale benchmark (sections 8.2, 12.1 and 16; #2003).
//!
//! Ignored by default; run in release mode:
//! `cargo test --release --locked --test records_scale -- --ignored --nocapture`
//!
//! Measures at 10 000 and 100 000 records (words alone and with 256-dimension unit vectors):
//! - single `put_declared_record` (with full `synchronous=FULL` + `fullfsync` durability),
//! - `find_records` by key (`id` order) and by text (`id` and `rank` orders),
//! - `match_records` of 1 text, 64 texts, 64 texts of ~1 900 tokens, and 1 text of 1 rare term,
//!   with the once-a-call part, counts, gather, query direction, vector scan, both directions and
//!   hits timed apart through `SqliteStore::lane_match_timed`, for a 100% reader and a 1% reader
//!   (reporting distinct terms counted and candidates gathered for each reader),
//! - `reindex_records` chunked rebuild total time, chunk pause overhead, longest single chunk,
//!   and concurrent writer wait during chunked rebuild through `SqliteStore::lane_reindex_timed`
//!   and `SqliteStore::with_rebuild_hook`,
//! - SQLite `EXPLAIN QUERY PLAN` for every lane statement at 10 000 and 100 000 records.
//!
//! Prints timings with no latency thresholds (section 16).
//!
//! `ideas_capture_at_25k`, `ideas_capture_at_100k` (#4022) and `ideas_capture_at_400k` (#4369)
//! are capture's one match of 64 texts over an Ideas-shaped kind of invented short sentences with
//! TaPaCo-like term frequencies, one size a run:
//! `cargo test --release --locked -p umbel --test it -- records_scale::ideas_capture_at_25k --ignored --nocapture`.
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rusqlite::{Connection, params};
use serde_json::json;
use umbel_store::conformance::samples;
use umbel_store::lane::{
    FindOrder, KeyFilter, LaneWrite, MatchVectors, Pointer, RecordDecl, RecordFind, RecordMatch,
    Standing, StandingView, TextQuery,
};
use umbel_store::{
    DocumentStore, EmbedError, Embedder, Expect, ModelId, ReaderFilter, canonical_json,
    record_target,
};
use umbel_store_embedded::{
    MatchTimings, QueryDirectionPlan, RebuildPoint, SqliteStore, StoreOptions,
};

const NS: &str = "notes";
const KIND: &str = "note";
const FIRST_PUT_AT: &str = "2026-11-20T00:00:00.000Z";
const AT: &str = "2026-11-23T00:00:00.000Z";
const VEC_DIM: usize = 256;

const COMMON_WORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "from", "this", "into", "soil", "water", "light", "bed",
    "spring", "autumn", "winter", "summer", "garden", "plants", "roots", "leaves",
];

const MEDIUM_WORDS: &[&str] = &[
    "prune",
    "mulch",
    "compost",
    "roses",
    "tomatoes",
    "basil",
    "lavender",
    "peppers",
    "garlic",
    "onions",
    "carrots",
    "beans",
    "squash",
    "thyme",
    "rosemary",
    "sage",
    "mint",
    "chives",
    "drainage",
    "loam",
    "clay",
    "sand",
    "frost",
    "shade",
    "trellis",
    "staking",
    "grafting",
    "cuttings",
    "seedlings",
    "germination",
    "pollination",
    "blossom",
    "harvest",
    "canopy",
    "rhizome",
    "tuber",
    "bulb",
    "perennial",
    "annual",
    "biennial",
];

fn decl() -> RecordDecl {
    RecordDecl {
        kind: KIND.to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").unwrap()],
        keys: vec![
            Pointer::parse("/bed").unwrap(),
            Pointer::parse("/tags").unwrap(),
        ],
        matched: Some(0),
    }
}

fn view_all() -> StandingView {
    StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec!["human:local".to_owned()],
        admit: vec![Standing::Unverified, Standing::Attested, Standing::Affirmed],
        levels: Vec::new(),
    }
}

/// Deterministic 256-dim stub embedder producing unit vectors without external weights.
struct ScaleStubEmbedder {
    model: ModelId,
}

impl ScaleStubEmbedder {
    fn vector_for(text: &str) -> Vec<f32> {
        let mut h: u64 = 0xcbf29ce484222325;
        for byte in text.as_bytes() {
            h ^= u64::from(*byte);
            h = h.wrapping_mul(0x100000001b3);
        }
        let mut out = vec![0.0f32; VEC_DIM];
        let mut norm_sq = 0.0f64;
        for slot in &mut out {
            h ^= h >> 12;
            h ^= h << 25;
            h ^= h >> 27;
            let val = ((h.wrapping_mul(0x2545F4914F6CDD1D) >> 40) as f32 / 16_777_216.0) - 0.5;
            *slot = val;
            norm_sq += f64::from(val) * f64::from(val);
        }
        let inv = (1.0 / norm_sq.sqrt()) as f32;
        for slot in &mut out {
            *slot *= inv;
        }
        out
    }
}

impl Embedder for ScaleStubEmbedder {
    fn model(&self) -> &ModelId {
        &self.model
    }
    fn dimensions(&self) -> usize {
        VEC_DIM
    }
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        Ok(texts.iter().map(|t| Self::vector_for(t)).collect())
    }
}

/// Deterministic realistic gardening note body with Zipf-like common/medium/rare vocabulary
/// (~9.9 distinct tokens per record, keeping 100 000 records around ~990k postings, safely inside
/// `MATCH_POSTINGS = 4 000 000`).
fn record_statement(i: usize) -> String {
    let c0 = COMMON_WORDS[i % COMMON_WORDS.len()];
    let c1 = COMMON_WORDS[(i * 3 + 7) % COMMON_WORDS.len()];
    let c2 = COMMON_WORDS[(i * 7 + 13) % COMMON_WORDS.len()];
    let m0 = MEDIUM_WORDS[i % MEDIUM_WORDS.len()];
    let m1 = MEDIUM_WORDS[(i * 5 + 11) % MEDIUM_WORDS.len()];
    let m2 = MEDIUM_WORDS[(i * 11 + 3) % MEDIUM_WORDS.len()];
    let m3 = MEDIUM_WORDS[(i * 13 + 17) % MEDIUM_WORDS.len()];
    let topic = i / 50;
    let rare = i / 4;
    format!(
        "{m0} {c0} {m1} {c1} {m2} {c2} {m3} cultivar{topic} plot{rare} section{}",
        i % 250
    )
}

/// Seed `count` raw records of [`KIND`] in batched transactions (1% readable by `group:onepct`,
/// 100% readable by `space`), so `reindex_records` builds every lane table through the real
/// production path.
fn seed_raw_records(db_path: &Path, count: usize) {
    seed_raw_records_of(db_path, KIND, count, |i| {
        let bed = match i % 4 {
            0 => "north",
            1 => "south",
            2 => "east",
            _ => "west",
        };
        json!({
            "statement": record_statement(i),
            "bed": bed,
            "tags": [MEDIUM_WORDS[i % MEDIUM_WORDS.len()], format!("g{}", i % 20)],
        })
    });
}

/// Seed `count` raw records of `kind` with the bodies `body` gives, as [`seed_raw_records`] does.
fn seed_raw_records_of(
    db_path: &Path,
    kind: &str,
    count: usize,
    body: impl Fn(usize) -> serde_json::Value,
) {
    let mut conn = Connection::open(db_path).unwrap();
    conn.pragma_update(None, "synchronous", "NORMAL").unwrap();
    let env_all =
        canonical_json(&serde_json::to_value(samples::envelope(&["space"], "seed", AT)).unwrap());
    let env_one = canonical_json(
        &serde_json::to_value(samples::envelope(&["space", "group:onepct"], "seed", AT)).unwrap(),
    );

    const BATCH: usize = 5_000;
    let mut rev: i64 = 0;
    for start in (0..count).step_by(BATCH) {
        let end = (start + BATCH).min(count);
        let tx = conn.transaction().unwrap();
        {
            let mut ins_rec = tx
                .prepare_cached(
                    "INSERT INTO records (ns, kind, id, rev, content_hash, body, envelope)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .unwrap();
            let mut ins_acc = tx
                .prepare_cached(
                    "INSERT INTO record_access (ns, kind, id, token) VALUES (?1, ?2, ?3, ?4)",
                )
                .unwrap();
            let mut ins_chg = tx
                .prepare_cached(
                    "INSERT INTO changes (rev, kind, target, content_hash, trace_id, at)
                     VALUES (?1, 'record', ?2, ?3, 'seed', ?4)",
                )
                .unwrap();
            let mut ins_cacc = tx
                .prepare_cached("INSERT INTO change_access (rev, token) VALUES (?1, ?2)")
                .unwrap();

            for i in start..end {
                let id = format!("n{i:06}");
                let target = record_target(NS, kind, &id);
                let in_one_pct = i % 100 == 0;
                // Give n000000 an earlier first change row and a later rewrite so the benchmark
                // verifies that `first_puts` matched `changes.target` instead of falling back to
                // the record envelope.
                if i == 0 {
                    rev += 1;
                    let first_hash = format!("sha256:{:064x}", u64::MAX);
                    ins_chg
                        .execute(params![rev, target, first_hash, FIRST_PUT_AT])
                        .unwrap();
                    ins_cacc.execute(params![rev, "space"]).unwrap();
                    ins_cacc.execute(params![rev, "group:onepct"]).unwrap();
                }
                rev += 1;
                let body_str = canonical_json(&body(i));
                let hash = format!("sha256:{i:064x}");
                let env_str = if in_one_pct { &env_one } else { &env_all };
                ins_rec
                    .execute(params![NS, kind, id, rev, hash, body_str, env_str])
                    .unwrap();
                ins_acc.execute(params![NS, kind, id, "space"]).unwrap();
                if in_one_pct {
                    ins_acc
                        .execute(params![NS, kind, id, "group:onepct"])
                        .unwrap();
                }
                ins_chg.execute(params![rev, target, hash, AT]).unwrap();
                ins_cacc.execute(params![rev, "space"]).unwrap();
                if in_one_pct {
                    ins_cacc.execute(params![rev, "group:onepct"]).unwrap();
                }
            }
        }
        tx.commit().unwrap();
    }
}

fn fmt_ms(d: Duration) -> String {
    format!("{:.2} ms", d.as_secs_f64() * 1000.0)
}

fn print_match(label: &str, t: &MatchTimings) {
    println!(
        "  {label:<38} total={:>9} | once={:>8} ident={:>7} counts={:>9} gather={:>9} qdir={:>9} vec={:>9} both={:>9} hits={:>7} | terms={} cands={}",
        fmt_ms(t.total),
        fmt_ms(t.once_a_call),
        fmt_ms(t.identical),
        fmt_ms(t.counts),
        fmt_ms(t.gather),
        fmt_ms(t.query_direction),
        fmt_ms(t.vector_scan),
        fmt_ms(t.both_directions),
        fmt_ms(t.hits),
        t.distinct_terms_counted,
        t.total_candidates,
    );
}

fn long_1900_token_text(seed: usize) -> String {
    // 1 900 short tokens (~12 KiB, under MAX_LANE_TEXT_BYTES = 16 KiB) mixing common, medium and
    // per-text words, matching the §8.2 "64 texts of 1 900 tokens" row.
    let mut parts = Vec::with_capacity(1900);
    for j in 0..1900usize {
        if j % 5 == 0 {
            parts.push(COMMON_WORDS[(seed + j) % COMMON_WORDS.len()].to_owned());
        } else if j % 3 == 0 {
            parts.push(MEDIUM_WORDS[(seed * 7 + j) % MEDIUM_WORDS.len()].to_owned());
        } else {
            parts.push(format!("w{}", (seed * 31 + j) % 900));
        }
    }
    let out = parts.join(" ");
    assert!(out.len() <= umbel_store::lane::MAX_LANE_TEXT_BYTES);
    out
}

fn run_scale_suite(count: usize) {
    println!("\n================================================================================");
    println!("SCALE BENCHMARK: {count} records (release, 256-dim vectors)");
    println!("================================================================================");

    let dir = tempfile::tempdir().unwrap();
    let other_store = SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap();
    let (go_tx, go_rx) = mpsc::sync_channel::<()>(0);
    let go_slot = Arc::new(Mutex::new(Some(go_tx)));
    let go_hook = Arc::clone(&go_slot);
    let store = SqliteStore::open(dir.path(), "main", StoreOptions::default())
        .unwrap()
        .with_rebuild_hook(Arc::new(move |point| {
            // While chunk 1 holds the write lock, release the pre-opened concurrent writer on
            // another kind so it contends on chunk 1's lock without inflating chunk 1 with
            // thread spawn or SQLite open overhead (§12.1).
            if point == RebuildPoint::InChunk(1)
                && let Some(tx) = go_hook.lock().unwrap().take()
            {
                tx.send(()).unwrap();
            }
        }));
    let decl = decl();
    let view = view_all();
    let reader_all = ReaderFilter::tokens(["space"]).unwrap();
    let reader_1pct = ReaderFilter::tokens(["group:onepct"]).unwrap();
    let model = ModelId::parse("scale256@0123456789abcdef").unwrap();
    let embedder = ScaleStubEmbedder {
        model: model.clone(),
    };

    let t_seed = Instant::now();
    seed_raw_records(&store.database_path(), count);
    println!("Seeded {count} raw records in {}", fmt_ms(t_seed.elapsed()));

    let writer_handle: JoinHandle<Duration> = std::thread::spawn(move || {
        let env = samples::envelope(&["space"], "concurrent-writer", AT);
        go_rx.recv().unwrap();
        let started = Instant::now();
        other_store
            .put_record(
                NS,
                "log",
                "during_rebuild",
                json!({ "note": "wrote between chunks" }),
                env,
                Expect::Absent,
            )
            .unwrap();
        started.elapsed()
    });

    // 1. Rebuild (words only, via production chunked reindex_records) + concurrent writer wait.
    let (rep, rt) = store
        .lane_reindex_timed(NS, &decl, &|_| Vec::new(), None, false)
        .unwrap();
    assert_eq!(rep.records, count as u64);
    assert!(!rep.superseded);
    let writer_wait = writer_handle.join().unwrap();
    // Verify `first_puts` matched `changes.target` (preserving n000000's rev 1 timestamp).
    {
        let conn = Connection::open(store.database_path()).unwrap();
        let (created_rev, created_at): (i64, String) = conn
            .query_row(
                "SELECT created_rev, created_at FROM record_lane WHERE ns = ?1 AND kind = ?2 AND id = 'n000000'",
                params![NS, KIND],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(created_rev, 1, "first_puts must recover initial rev 1");
        assert_eq!(
            created_at, FIRST_PUT_AT,
            "first_puts must recover initial timestamp from changes.target"
        );
    }
    let status = store.lane_status(NS, &decl).unwrap();
    let active_chunks: Duration = rt.chunks.iter().copied().sum();
    println!(
        "Rebuild (words only): total={} | first_puts={} | chunks={} (active={}, longest={}) | pauses={} | end={} | concurrent_writer_wait={}",
        fmt_ms(rt.total),
        fmt_ms(rt.first_puts),
        rt.chunks.len(),
        fmt_ms(active_chunks),
        fmt_ms(rt.longest_chunk()),
        fmt_ms(rt.pause_total),
        fmt_ms(rt.end_rebuild),
        fmt_ms(writer_wait),
    );
    println!(
        "LaneStatus: records={} postings={} with_match={} state={:?}",
        status.records, status.postings, status.with_match, status.state
    );

    // 2. Single put_declared_record at scale (median of 5 real fsync'd puts).
    let env = samples::envelope(&["space"], "put", AT);
    let mut put_times = Vec::new();
    for j in 0..5usize {
        let t = Instant::now();
        store
            .put_declared_record(
                NS,
                &decl,
                &format!("extra_{j}"),
                json!({
                    "statement": record_statement(count + j),
                    "bed": "north",
                    "tags": ["roses", "bench"],
                }),
                env.clone(),
                Expect::Absent,
                LaneWrite {
                    flags: Vec::new(),
                    evidence: None,
                    model: None,
                    // The production path: the check reads the writer's use (D212).
                    quota: Some(umbel_store::lane::RecordQuota::unlimited()),
                    ..LaneWrite::default()
                },
                &reader_all,
            )
            .unwrap();
        put_times.push(t.elapsed());
    }
    put_times.sort();
    println!(
        "Single put_declared_record (median of 5): {} (min={}, max={})",
        fmt_ms(put_times[2]),
        fmt_ms(put_times[0]),
        fmt_ms(put_times[4])
    );

    // 3. Find by key and by text (id + rank).
    let find_key = RecordFind {
        kind: KIND.to_owned(),
        keys: vec![KeyFilter {
            key: Pointer::parse("/bed").unwrap(),
            any: vec!["north".to_owned()],
        }],
        standings: Vec::new(),
        verified_only: false,
        text: None,
        order: FindOrder::Id,
        after: None,
        limit: 50,
        total: true,
    };
    let t = Instant::now();
    let page = store
        .find_records(NS, &decl, &find_key, &view, &reader_all)
        .unwrap();
    println!(
        "Find by key (limit=50, total={:?}): {}",
        page.total,
        fmt_ms(t.elapsed())
    );

    let find_text_id = RecordFind {
        kind: KIND.to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "prune roses winter mulch".to_owned(),
            fields: Vec::new(),
        }),
        order: FindOrder::Id,
        after: None,
        limit: 50,
        total: true,
    };
    let t = Instant::now();
    let page = store
        .find_records(NS, &decl, &find_text_id, &view, &reader_all)
        .unwrap();
    println!(
        "Find by text (order=id, total={:?}): {}",
        page.total,
        fmt_ms(t.elapsed())
    );

    let find_text_rank = RecordFind {
        order: FindOrder::Rank,
        ..find_text_id.clone()
    };
    let t = Instant::now();
    let page = store
        .find_records(NS, &decl, &find_text_rank, &view, &reader_all)
        .unwrap();
    println!(
        "Find by text (order=rank, total={:?}, cut={}): {}",
        page.total,
        page.cut,
        fmt_ms(t.elapsed())
    );

    // 4. Match queries (words alone) for 100% reader and 1% reader.
    let one_text = vec![record_statement(42)];
    let texts_64: Vec<String> = (0..64).map(|i| record_statement(i * 100)).collect();
    let texts_64_long: Vec<String> = (0..64).map(long_1900_token_text).collect();
    let one_rare = vec![format!("plot{}", (count / 4) - 1)];

    let mk_match = |texts: Vec<String>| RecordMatch {
        kind: KIND.to_owned(),
        texts,
        k: 20,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };

    println!(
        "\nMatch (WORDS ONLY) — note: 100% and 1% readers pool different records and count different terms:"
    );
    for (r_label, reader) in [("100% reader", &reader_all), ("1% reader", &reader_1pct)] {
        for (q_label, texts) in [
            ("1 text", one_text.clone()),
            ("64 texts", texts_64.clone()),
            ("64 texts x 1900 tok", texts_64_long.clone()),
            ("1 text (1 rare term)", one_rare.clone()),
        ] {
            let (_, tm) = store
                .lane_match_timed(NS, &decl, &mk_match(texts), None, &view, reader)
                .unwrap();
            print_match(&format!("{r_label} / {q_label}"), &tm);
        }
    }

    // 5. Populate 256-dim vectors via production reindex_records (vectors_only = true).
    let (vrep, vrt) = store
        .lane_reindex_timed(NS, &decl, &|_| Vec::new(), Some(&embedder), true)
        .unwrap();
    assert_eq!(vrep.vectors_written, (count + 5) as u64);
    println!(
        "\nVector backfill (vectors_only, {VEC_DIM}-dim, {} vectors): {}",
        vrep.vectors_written,
        fmt_ms(vrt.vectors)
    );

    // 5b. Put and find with 256-dim vectors present (§16 "words alone and with vectors").
    let mut put_vec_times = Vec::new();
    for j in 0..5usize {
        let statement = record_statement(count + 100 + j);
        let vec_data = ScaleStubEmbedder::vector_for(&statement);
        let t = Instant::now();
        let meta = store
            .put_declared_record(
                NS,
                &decl,
                &format!("extra_vec_{j}"),
                json!({
                    "statement": statement,
                    "bed": "north",
                    "tags": ["roses", "bench"],
                }),
                env.clone(),
                Expect::Absent,
                LaneWrite {
                    flags: Vec::new(),
                    evidence: None,
                    model: Some(model.clone()),
                    // The production path: the check reads the writer's use (D212).
                    quota: Some(umbel_store::lane::RecordQuota::unlimited()),
                    ..LaneWrite::default()
                },
                &reader_all,
            )
            .unwrap();
        let digest = umbel_store::lane::match_digest(&statement).unwrap();
        assert!(
            store
                .put_record_vector(
                    NS,
                    &decl,
                    &format!("extra_vec_{j}"),
                    &digest,
                    &model,
                    vec_data,
                )
                .unwrap()
        );
        assert!(meta.meta.rev > 0);
        put_vec_times.push(t.elapsed());
    }
    put_vec_times.sort();
    println!(
        "Single put_declared_record + put_record_vector (median of 5): {} (min={}, max={})",
        fmt_ms(put_vec_times[2]),
        fmt_ms(put_vec_times[0]),
        fmt_ms(put_vec_times[4])
    );

    let t = Instant::now();
    let page = store
        .find_records(NS, &decl, &find_key, &view, &reader_all)
        .unwrap();
    println!(
        "Find by key (with vectors, limit=50, total={:?}): {}",
        page.total,
        fmt_ms(t.elapsed())
    );
    let t = Instant::now();
    let page = store
        .find_records(NS, &decl, &find_text_id, &view, &reader_all)
        .unwrap();
    println!(
        "Find by text (with vectors, order=id, total={:?}): {}",
        page.total,
        fmt_ms(t.elapsed())
    );
    let t = Instant::now();
    let page = store
        .find_records(NS, &decl, &find_text_rank, &view, &reader_all)
        .unwrap();
    println!(
        "Find by text (with vectors, order=rank, total={:?}, cut={}): {}",
        page.total,
        page.cut,
        fmt_ms(t.elapsed())
    );

    // 6. Match queries (WORDS + 256-DIM VECTORS) for 100% reader and 1% reader.
    let mk_vecs = |texts: &[String]| {
        let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
        MatchVectors {
            model: model.clone(),
            weight: 0.5,
            vectors: embedder.embed(&refs).unwrap(),
        }
    };

    println!("\nMatch (WORDS + 256-DIM VECTORS):");
    for (r_label, reader) in [("100% reader", &reader_all), ("1% reader", &reader_1pct)] {
        for (q_label, texts) in [
            ("1 text", one_text.clone()),
            ("64 texts", texts_64.clone()),
            ("1 text (1 rare term)", one_rare.clone()),
        ] {
            let vecs = mk_vecs(&texts);
            let (mp, tm) = store
                .lane_match_timed(NS, &decl, &mk_match(texts), Some(&vecs), &view, reader)
                .unwrap();
            assert!(matches!(
                mp.meaning,
                umbel_store::lane::MeaningState::Served(_)
            ));
            print_match(&format!("{r_label} / {q_label}"), &tm);
        }
    }

    // 6b. Full rebuild with 256-dim vectors (fresh model replaces prior vectors end-to-end).
    let fresh_model = ModelId::parse("scale256-full@fedcba9876543210").unwrap();
    let fresh_embedder = ScaleStubEmbedder {
        model: fresh_model.clone(),
    };
    let store_plain = SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap();
    let (full_rep, full_rt) = store_plain
        .lane_reindex_timed(NS, &decl, &|_| Vec::new(), Some(&fresh_embedder), false)
        .unwrap();
    assert_eq!(full_rep.records, (count + 10) as u64);
    assert_eq!(full_rep.vectors_written, (count + 10) as u64);
    assert_eq!(full_rep.vectors_removed, (count + 10) as u64);
    assert!(!full_rep.superseded);
    let full_active: Duration = full_rt.chunks.iter().copied().sum();
    println!(
        "\nRebuild (with {VEC_DIM}-dim vectors): total={} | chunks={} (active={}, longest={}) | pauses={} | end={} | vectors={} (written={}, removed={})",
        fmt_ms(full_rt.total),
        full_rt.chunks.len(),
        fmt_ms(full_active),
        fmt_ms(full_rt.longest_chunk()),
        fmt_ms(full_rt.pause_total),
        fmt_ms(full_rt.end_rebuild),
        fmt_ms(full_rt.vectors),
        full_rep.vectors_written,
        full_rep.vectors_removed,
    );

    // 7. SQLite EXPLAIN QUERY PLAN for every lane statement at this scale.
    println!("\nSQLite EXPLAIN QUERY PLAN at {count} records:");
    let plans = store_plain
        .explain_lane_plans(NS, &decl, &view, &reader_all, fresh_model.as_str())
        .unwrap();
    for (name, lines) in &plans {
        println!("  [{name}] {}", lines.join(" -> "));
    }
}

#[test]
#[ignore = "scale benchmark at 10 000 and 100 000 records; run in release with --ignored --nocapture"]
fn records_scale_10k_and_100k() {
    run_scale_suite(10_000);
    run_scale_suite(100_000);
}

// ---------------------------------------------------------------------------------------------
// `ideas-capture` at scale (#4022): an Ideas-shaped kind of short sentences with TaPaCo-like
// term frequencies, and capture's one match of 64 texts with its key filter on `/role`.
// ---------------------------------------------------------------------------------------------

/// The Ideas wording kind's shape (`plugins/ideas/umbel-plugin.toml`): a standing kind matched on
/// `/statement`, with the `/role` key capture filters on.
const WORDING_KIND: &str = "wording";

/// Distinct words of the invented vocabulary.
const VOCABULARY: usize = 30_000;

/// The Zipf exponent of the invented vocabulary. Short conversational sentences, as TaPaCo's are,
/// lean on a few words: at this exponent the commonest word is in about two thirds of the
/// records, the fifth in about a sixth, and a text's terms hold about 90% of the store between
/// them at 25 000 records, so most texts gather 10 000 to 20 000 candidates.
const ZIPF_EXPONENT: f64 = 1.1;

/// Most texts a capture matches at once (`MAX_MATCH_TEXTS`).
const CAPTURE_TEXTS: usize = 64;

fn wording_decl() -> RecordDecl {
    RecordDecl {
        kind: WORDING_KIND.to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").unwrap()],
        keys: vec![Pointer::parse("/role").unwrap()],
        matched: Some(0),
    }
}

/// A deterministic xorshift64* stream, so every run seeds and asks the same sentences.
struct Stream(u64);

impl Stream {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// A number in `[0, 1)`.
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// Invented sentences whose words follow Zipf's law over [`VOCABULARY`] words: 3 to 13 words a
/// sentence, about 8 on average, as TaPaCo's short sentences are. The words are invented too:
/// syllables of one consonant and `a`, `o` or `u`, which the porter stemmer leaves whole, so each
/// rank is one term. No sentence is anyone's.
struct Sentences {
    cdf: Vec<f64>,
    stream: Stream,
}

impl Sentences {
    fn new(seed: u64) -> Self {
        let weights: Vec<f64> = (1..=VOCABULARY)
            .map(|rank| 1.0 / (rank as f64).powf(ZIPF_EXPONENT))
            .collect();
        let total: f64 = weights.iter().sum();
        let mut sum = 0.0;
        let cdf = weights
            .iter()
            .map(|weight| {
                sum += weight / total;
                sum
            })
            .collect();
        Self {
            cdf,
            stream: Stream(seed),
        }
    }

    fn word(rank: usize) -> String {
        const CONSONANTS: &[u8] = b"bdfgklmnprstvz";
        const VOWELS: &[u8] = b"aou";
        let base = CONSONANTS.len() * VOWELS.len();
        // At least two syllables, and one spelling a rank.
        let mut n = rank + base;
        let mut syllables = Vec::new();
        while n > 0 {
            let syllable = n % base;
            syllables.push([
                CONSONANTS[syllable / VOWELS.len()],
                VOWELS[syllable % VOWELS.len()],
            ]);
            n /= base;
        }
        syllables
            .iter()
            .rev()
            .flat_map(|pair| pair.iter().map(|byte| char::from(*byte)))
            .collect()
    }

    fn sentence(&mut self) -> String {
        let length = 3 + self.stream.below(6) + self.stream.below(6);
        (0..length)
            .map(|_| {
                let draw = self.stream.unit();
                let rank = self.cdf.partition_point(|edge| *edge < draw);
                Self::word(rank.min(VOCABULARY - 1))
            })
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// The 1-minute load average, printed beside the timings (the owner asked for the load next to
/// every figure). Windows has no load average: there it is the processor's load and queue length.
fn load_average() -> String {
    let run = |program: &str, args: &[&str]| {
        std::process::Command::new(program)
            .args(args)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| String::from_utf8(out.stdout).ok())
            .map(|text| text.trim().to_owned())
            .filter(|text| !text.is_empty())
    };
    run("uptime", &[])
        .or_else(|| {
            run(
                "powershell",
                &[
                    "-NoProfile",
                    "-Command",
                    "'processor ' + (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average + '%, queue ' + (Get-CimInstance Win32_PerfFormattedData_PerfOS_System).ProcessorQueueLength",
                ],
            )
        })
        .unwrap_or_else(|| "unknown".to_owned())
}

/// Seed `count` wordings, rebuild the lane, and time capture's match three times, words alone
/// and with 256-dimension vectors. Returns the words-alone median. With `ratio_bound`, holds
/// step 4's chosen plan to half of step 4 by lane (#4022); a size past the measured ones
/// (#4369) only reports the two.
fn run_capture_suite(count: usize, ratio_bound: bool) -> Duration {
    println!("\n================================================================================");
    println!("IDEAS CAPTURE SCALE: {count} wordings (release, TaPaCo-like terms, #4022)");
    println!("================================================================================");
    let dir = tempfile::tempdir().unwrap();
    let store = SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap();
    let decl = wording_decl();
    let view = view_all();
    let reader_all = ReaderFilter::tokens(["space"]).unwrap();

    let t_seed = Instant::now();
    let mut seeded = Sentences::new(0x4022_0001);
    let statements: Vec<String> = (0..count).map(|_| seeded.sentence()).collect();
    seed_raw_records_of(&store.database_path(), WORDING_KIND, count, |i| {
        // Most wordings are held; capture's filter also admits declined ones.
        let role = match i % 20 {
            0 => "declined",
            1 => "superseded",
            _ => "held",
        };
        json!({ "statement": statements[i], "role": role })
    });
    println!(
        "Seeded {count} raw wordings in {}",
        fmt_ms(t_seed.elapsed())
    );
    let (rep, rt) = store
        .lane_reindex_timed(NS, &decl, &|_| Vec::new(), None, false)
        .unwrap();
    assert_eq!(rep.records, count as u64);
    let status = store.lane_status(NS, &decl).unwrap();
    println!(
        "Rebuild: {} | LaneStatus: records={} postings={}",
        fmt_ms(rt.total),
        status.records,
        status.postings
    );

    // Capture's texts are new sentences of the same speech, not ones the store holds.
    let mut asked = Sentences::new(0x4022_0002);
    let texts: Vec<String> = (0..CAPTURE_TEXTS).map(|_| asked.sentence()).collect();
    let query = RecordMatch {
        kind: WORDING_KIND.to_owned(),
        texts: texts.clone(),
        // Capture asks one more than `k` (`match_::query`), and the TaPaCo benchmark that found
        // #4022 asks `k` 1 (`bench/src/ideas.rs`, `CAPTURE_K`); the vocabulary's default is 5.
        k: 2,
        keys: vec![KeyFilter {
            key: Pointer::parse("/role").unwrap(),
            any: vec!["held".to_owned(), "declined".to_owned()],
        }],
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };

    // Each plan of step 4 forced once, for a reader of everything and one of 1%: one answer
    // whichever reads, and each plan's time.
    let reader_1pct = ReaderFilter::tokens(["group:onepct"]).unwrap();
    let mut answers = Vec::new();
    for (label, reader) in [("100%", &reader_all), ("1%", &reader_1pct)] {
        let mut pages = Vec::new();
        for plan in [
            QueryDirectionPlan::ByLane,
            QueryDirectionPlan::ByTerm,
            QueryDirectionPlan::Chosen,
        ] {
            let forced = SqliteStore::open(dir.path(), "main", StoreOptions::default())
                .unwrap()
                .with_query_direction(plan);
            let (page, tm) = forced
                .lane_match_timed(NS, &decl, &query, None, &view, reader)
                .unwrap();
            print_match(&format!("{label} reader, step 4 {plan:?}"), &tm);
            pages.push(page);
        }
        assert_eq!(
            pages[0], pages[1],
            "{label}: both plans of step 4 give one answer"
        );
        assert_eq!(
            pages[0], pages[2],
            "{label}: the chosen plans give that answer"
        );
        answers.push(pages.swap_remove(0));
    }

    let by_lane_store = SqliteStore::open(dir.path(), "main", StoreOptions::default())
        .unwrap()
        .with_query_direction(QueryDirectionPlan::ByLane);
    let mut words_alone = Vec::new();
    let mut chosen_step4 = Vec::new();
    let mut by_lane_step4 = Vec::new();
    println!(
        "\nCapture match, words alone, 100% reader (load before: {})",
        load_average()
    );
    for run in 1..=3 {
        // Step 4 by lane, interleaved with the chosen plan, both warm, for the bound below.
        let (_, tm) = by_lane_store
            .lane_match_timed(NS, &decl, &query, None, &view, &reader_all)
            .unwrap();
        print_match(&format!("run {run}, step 4 by lane"), &tm);
        by_lane_step4.push(tm.query_direction);
        let (page, tm) = store
            .lane_match_timed(NS, &decl, &query, None, &view, &reader_all)
            .unwrap();
        assert_eq!(page.results.len(), CAPTURE_TEXTS);
        assert_eq!(page, answers[0], "the chosen plans give the same answer");
        print_match(&format!("run {run}"), &tm);
        println!(
            "    query direction share {:.0}%, {:.1} µs a candidate",
            100.0 * tm.query_direction.as_secs_f64() / tm.total.as_secs_f64(),
            1e6 * tm.query_direction.as_secs_f64() / tm.total_candidates.max(1) as f64
        );
        words_alone.push(tm.total);
        chosen_step4.push(tm.query_direction);
    }
    words_alone.sort();
    chosen_step4.sort();
    by_lane_step4.sort();
    // The bound that keeps #4022 fixed: the chosen plan's median step 4 takes at most half of
    // the median of step 4 read by lane, three warm runs of each interleaved in the same run on
    // a quiet machine. When it was fixed, one forced run of each plan on an Apple M4 gave a
    // quarter at 25 000 records and about a third at 100 000; these medians on an Intel i9-7900X
    // gave 27% and 38% (#4022). It is a regression target for comparable quiet runs, not a ratio
    // every machine or a busy one is sure to show.
    println!(
        "Step 4 medians: chosen {} against by lane {}",
        fmt_ms(chosen_step4[1]),
        fmt_ms(by_lane_step4[1])
    );
    assert!(
        !ratio_bound || chosen_step4[1] * 2 <= by_lane_step4[1],
        "step 4 chosen {:?} against by lane {:?}",
        chosen_step4[1],
        by_lane_step4[1]
    );

    let model = ModelId::parse("scale256@0123456789abcdef").unwrap();
    let embedder = ScaleStubEmbedder {
        model: model.clone(),
    };
    let (vrep, vrt) = store
        .lane_reindex_timed(NS, &decl, &|_| Vec::new(), Some(&embedder), true)
        .unwrap();
    println!(
        "\nVector backfill ({VEC_DIM}-dim, {} vectors): {}",
        vrep.vectors_written,
        fmt_ms(vrt.vectors)
    );
    let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
    let vectors = MatchVectors {
        model: model.clone(),
        weight: 0.5,
        vectors: embedder.embed(&refs).unwrap(),
    };
    println!(
        "Capture match, words + {VEC_DIM}-dim vectors, 100% reader (load before: {})",
        load_average()
    );
    for run in 1..=3 {
        let (page, tm) = store
            .lane_match_timed(NS, &decl, &query, Some(&vectors), &view, &reader_all)
            .unwrap();
        assert!(matches!(
            page.meaning,
            umbel_store::lane::MeaningState::Served(_)
        ));
        print_match(&format!("run {run}"), &tm);
    }
    println!("Load after: {}", load_average());
    words_alone[1]
}

/// Half the host's 25-second deadline for a compiled call, which capture's match must stay well
/// inside on an idle machine so a loaded one still answers (#4022). It guards against a
/// disaster only: the match before the fix also fitted it (4.8 s and 7.4 s), so the ratio of
/// step 4's plans in [`run_capture_suite`] is the bound that keeps the fix.
const CAPTURE_MATCH_BOUND: Duration = Duration::from_millis(12_500);

#[test]
#[ignore = "ideas-capture scale at 25 000 wordings (#4022); run in release with --ignored --nocapture"]
fn ideas_capture_at_25k() {
    let median = run_capture_suite(25_000, true);
    assert!(median <= CAPTURE_MATCH_BOUND, "{median:?}");
}

#[test]
#[ignore = "ideas-capture scale at 100 000 wordings (#4022); run in release with --ignored --nocapture"]
fn ideas_capture_at_100k() {
    let median = run_capture_suite(100_000, true);
    assert!(median <= CAPTURE_MATCH_BOUND, "{median:?}");
}

#[test]
#[ignore = "ideas-capture scale at 400 000 wordings (#4369); run in release with --ignored --nocapture"]
fn ideas_capture_at_400k() {
    // A measurement past the sizes #4022 bounded: it reports the match and step 4's plans and
    // holds only their answers to agree, since nothing yet states that this size fits (#4369).
    let median = run_capture_suite(400_000, false);
    println!(
        "Median {} against the bound {} at 100 000",
        fmt_ms(median),
        fmt_ms(CAPTURE_MATCH_BOUND)
    );
}
