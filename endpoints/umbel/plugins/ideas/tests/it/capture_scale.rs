//! A whole `ideas-capture` call through the host, timed at 25 000, 100 000 and 400 000 held
//! ideas (#4369), beside the host's 25-second deadline for a compiled call. Each call holds as
//! many items as the pack's `capture_wordings` lets it (#4534): 64 up to 100 000 wordings, and
//! fewer past it, where a call of 64 is first checked to be refused with the most that fit.
//!
//! Ignored by default; one size a run, in release:
//! `cargo test --release --locked -p umbel-plugin-ideas --test it -- capture_scale::capture_at_25k --ignored --nocapture`
//!
//! The store is seeded without the host: one idea is captured through it, and its idea and
//! wording rows are copied, with new ids, statements and content hashes, straight into the
//! space's database; `store-records-reindex` then rebuilds both kinds' lanes as an operator
//! would. Capturing 100 000 ideas through the host 64 at a time would take hours, and what the
//! timed call reads is the same: the lane, and the idea of each candidate. The rebuild charges
//! the seeded rows to the template's effective principal, `human:ada`, for whom the capturing
//! agent acts, as a store that person filled would be; the fixture's auth mode `none` leaves
//! the quota unlimited, but each timed put still reads that use. Every seeded wording is held,
//! and a few seeded sentences repeat one another as separate ideas, which a real capture would
//! have made sightings. The seed writes no `change_principal` rows, which only change feeds and
//! export read.
//!
//! The statements are invented: Zipf-distributed words of invented syllables, from the
//! generator `endpoints/umbel/tests/it/records_scale.rs` uses for capture's match alone (#4022),
//! with other seeds. The first timed call repeats three held statements and one of its own, so
//! the sighting path is timed and checked too.
//! No sentence is anyone's.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rusqlite::{Connection, params};
use serde_json::{Value, json};
use umbel_store::{ContentHash, canonical_json};

use crate::support::*;

/// The host's deadline for a compiled call.
const DEADLINE: Duration = Duration::from_secs(25);
/// Distinct words of the invented vocabulary.
const VOCABULARY: usize = 30_000;
/// The Zipf exponent of the invented vocabulary (`records_scale.rs`, #4022).
const ZIPF_EXPONENT: f64 = 1.1;
/// The most items one capture takes, the pack's `capture_max`.
const CAPTURE_ITEMS: usize = 64;
/// The default pack's `capture_wordings`: the wordings a capture of 64 may be matched against.
const CAPTURE_WORDINGS: usize = 100_000;
/// Timed calls, each of new statements, after a warm-up call.
const RUNS: usize = 3;

/// A deterministic xorshift64* stream.
struct Stream(u64);

impl Stream {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// Invented sentences of 3 to 13 Zipf-distributed words, as `records_scale.rs`'s `Sentences`.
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

/// The 1-minute load average where `uptime` answers, else what Windows reports of the processor.
fn load() -> String {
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

/// The space `main`'s database: the one file under the workspace that SQLite opens as a store
/// with a record lane.
fn database(root: &Path) -> PathBuf {
    let mut stack = vec![root.to_path_buf()];
    let mut found = Vec::new();
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else if path.file_name().is_some_and(|n| n == "store.sqlite3") {
                let conn = Connection::open(&path).unwrap();
                let has: i64 = conn
                    .query_row(
                        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'record_lane'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                if has == 1 {
                    found.push(path);
                }
            }
        }
    }
    assert_eq!(
        found.len(),
        1,
        "one store database under {}: {found:?}",
        root.display()
    );
    found.remove(0)
}

/// One stored row of the template.
struct Row {
    kind: String,
    id: String,
    hash: String,
    body: String,
    envelope: String,
}

fn template_rows(conn: &Connection, idea: &str) -> Vec<Row> {
    let mut select = conn
        .prepare(
            "SELECT kind, id, content_hash, body, envelope FROM records
             WHERE kind IN ('idea', 'wording') AND (id = ?1 OR id = ?1 || '.1') ORDER BY kind",
        )
        .unwrap();
    let rows: Vec<Row> = select
        .query_map([idea], |r| {
            Ok(Row {
                kind: r.get(0)?,
                id: r.get(1)?,
                hash: r.get(2)?,
                body: r.get(3)?,
                envelope: r.get(4)?,
            })
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(rows.len(), 2, "the template's idea and its first wording");
    for row in &rows {
        let body: Value = serde_json::from_str(&row.body).unwrap();
        assert_eq!(
            ContentHash::of(canonical_json(&body).as_bytes()).as_str(),
            row.hash,
            "a record's hash is that of its body's canonical JSON"
        );
        assert_eq!(
            canonical_json(&body),
            row.body,
            "the store keeps a body as its canonical JSON, as the seed writes it"
        );
    }
    rows
}

/// Copy the template's two rows `count` times, the `n`th with `statements[n]`, straight into
/// the database.
fn seed(db: &Path, template_idea: &str, template_statement: &str, statements: &[String]) {
    let mut conn = Connection::open(db).unwrap();
    conn.busy_timeout(Duration::from_secs(30)).unwrap();
    conn.pragma_update(None, "synchronous", "NORMAL").unwrap();
    let rows = template_rows(&conn, template_idea);
    // Each row's access tokens as the host set them: the idea's from the default access, the
    // wording's inherited from its idea (D169).
    let tokens: Vec<Vec<String>> = rows
        .iter()
        .map(|row| {
            let mut select = conn
                .prepare(
                    "SELECT token FROM record_access WHERE kind = ?1 AND id = ?2 ORDER BY token",
                )
                .unwrap();
            select
                .query_map([&row.kind, &row.id], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        })
        .collect();
    let ns: String = conn
        .query_row(
            "SELECT ns FROM records WHERE kind = 'idea' AND id = ?1",
            [template_idea],
            |r| r.get(0),
        )
        .unwrap();
    let (mut rev, at): (i64, String) = conn
        .query_row(
            "SELECT rev, at FROM changes ORDER BY rev DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let quoted = |text: &str| serde_json::to_string(text).unwrap();
    const BATCH: usize = 5_000;
    for start in (0..statements.len()).step_by(BATCH) {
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
            for (n, statement) in statements.iter().enumerate().skip(start).take(BATCH) {
                let idea = format!("idea-{:024x}", 0x4369_0000_0000_0000_u64 + n as u64);
                for (row, tokens) in rows.iter().zip(&tokens) {
                    let id = row.id.replacen(template_idea, &idea, 1);
                    let body = row
                        .body
                        .replace(template_idea, &idea)
                        .replace(&quoted(template_statement), &quoted(statement));
                    let value: Value = serde_json::from_str(&body).unwrap();
                    let body = canonical_json(&value);
                    let hash = ContentHash::of(body.as_bytes());
                    let envelope = row.envelope.replace(&row.hash, hash.as_str());
                    rev += 1;
                    ins_rec
                        .execute(params![
                            ns,
                            row.kind,
                            id,
                            rev,
                            hash.as_str(),
                            body,
                            envelope
                        ])
                        .unwrap();
                    let target = umbel_store::record_target(&ns, &row.kind, &id);
                    ins_chg
                        .execute(params![rev, target, hash.as_str(), at])
                        .unwrap();
                    for token in tokens {
                        ins_acc.execute(params![ns, row.kind, id, token]).unwrap();
                        ins_cacc.execute(params![rev, token]).unwrap();
                    }
                }
            }
        }
        tx.commit().unwrap();
    }
}

/// What each of `statements` must end as: a sighting when the store or an earlier item of the
/// call holds it, else captured.
fn expected(held: &BTreeSet<&str>, statements: &[String]) -> Vec<&'static str> {
    let mut seen = BTreeSet::new();
    statements
        .iter()
        .map(|statement| {
            if held.contains(statement.as_str()) || !seen.insert(statement.as_str()) {
                "sighting"
            } else {
                "captured"
            }
        })
        .collect()
}

fn capture_input(statements: &[String], key: &str) -> Value {
    let ideas: Vec<Value> = statements
        .iter()
        .map(|statement| json!({ "statement": statement, "type": "position", "said": "person" }))
        .collect();
    // `k` 1, as the TaPaCo benchmark that found #4022 captures (`bench/src/ideas.rs`).
    json!({ "ideas": ideas, "k": 1, "idempotencyKey": key })
}

/// Time one capture of `statements` under `key` and check each item's outcome.
async fn timed_capture(
    fx: &Fx,
    statements: &[String],
    key: &str,
    want: &[&str],
    replayed: bool,
) -> Duration {
    let started = Instant::now();
    let result = fx
        .agent("ideas-capture", capture_input(statements, key))
        .await;
    let took = started.elapsed();
    assert_eq!(result["success"], true, "{result}");
    let d = data(&result);
    assert_eq!(d["replayed"], replayed, "{d}");
    let items = d["ideas"].as_array().unwrap();
    assert_eq!(items.len(), statements.len());
    let mut outcomes: BTreeMap<String, usize> = BTreeMap::new();
    for (item, want) in items.iter().zip(want) {
        let outcome = item["outcome"].as_str().unwrap();
        // A replay answers every item `replayed`, its sightings included.
        let ok = if replayed {
            outcome == "replayed"
        } else {
            outcome == *want
        };
        assert!(ok, "item {item} ended {outcome}, want {want}");
        assert!(item["id"].as_str().unwrap().starts_with("idea-"));
        *outcomes.entry(outcome.to_owned()).or_default() += 1;
    }
    assert!(
        warning(&result, "MATCH_UNAVAILABLE").is_none(),
        "the match ran: {result}"
    );
    println!(
        "  {:>9.0} ms  {outcomes:?}  (load: {})",
        took.as_secs_f64() * 1000.0,
        load()
    );
    took
}

async fn run(count: usize) {
    println!("\n================================================================================");
    println!("IDEAS-CAPTURE, WHOLE CALL: {count} held ideas (release, #4369)");
    println!("================================================================================");
    let mut fx = Fx::new();
    let mut seeded = Sentences::new(0x4369_0001);
    let statements: Vec<String> = (0..count).map(|_| seeded.sentence()).collect();

    // The template: one idea captured through the host, with a statement no seed can be.
    let template_statement = "Template statement for the capture scale seed.";
    let template = fx
        .agent(
            "ideas-capture",
            capture_input(&[template_statement.to_owned()], "scale-template"),
        )
        .await;
    let template_idea = data(&template)["ideas"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let db = database(fx.dir.path());
    let t_seed = Instant::now();
    seed(&db, &template_idea, template_statement, &statements);
    println!(
        "Seeded {count} ideas and wordings in {:.1} s",
        t_seed.elapsed().as_secs_f64()
    );

    fx.at(NOW);
    for kind in ["idea", "wording"] {
        let started = Instant::now();
        let rebuilt = fx
            .operator(
                "store-records-reindex",
                json!({ "space": "main", "plugin": "ideas", "kind": kind }),
            )
            .await;
        assert_eq!(rebuilt["success"], true, "{rebuilt}");
        println!(
            "Rebuilt the {kind} lane in {:.1} s: {}",
            started.elapsed().as_secs_f64(),
            rebuilt["data"]
        );
    }
    fx.at(NOW);
    let totals = data(&fx.agent("ideas-guide", json!({})).await)["totals"].clone();
    assert_eq!(totals["ideas"], count as u64 + 1, "{totals}");

    let held: BTreeSet<&str> = statements.iter().map(String::as_str).collect();
    let mut asked = Sentences::new(0x4369_0002);
    let mut calls: Vec<Vec<String>> = (0..=RUNS)
        .map(|_| (0..CAPTURE_ITEMS).map(|_| asked.sentence()).collect())
        .collect();
    // The most a call may hold over `count + 1` wordings (#4534). The calls below add at most
    // `items` wordings each, too few to lower it at these sizes.
    let wordings = count + 1;
    let items = CAPTURE_ITEMS.min(CAPTURE_ITEMS * CAPTURE_WORDINGS / wordings);
    if items < CAPTURE_ITEMS {
        let started = Instant::now();
        let refused = fx
            .agent("ideas-capture", capture_input(&calls[0], "scale-full"))
            .await;
        assert_eq!(code(&refused), "QUOTA_EXCEEDED", "{refused}");
        assert_eq!(
            refused["error"]["details"]["maxItems"], items as u64,
            "{refused}"
        );
        println!(
            "A capture of {CAPTURE_ITEMS} refused in {:.0} ms: at most {items} fit over {wordings} wordings",
            started.elapsed().as_secs_f64() * 1000.0
        );
    }
    for call in &mut calls {
        call.truncate(items);
    }
    // The first timed call: three sightings of held ideas and one item repeated within it.
    calls[1][..3].clone_from_slice(&statements[..3]);
    calls[1][4] = calls[1][3].clone();
    let mut held_now = held.clone();

    // The match alone through the host, `ideas-match` of the same texts, writing nothing.
    println!("ideas-match of {items} statements, k 1:");
    for run in 1..=2 {
        let started = Instant::now();
        let matched = fx
            .agent("ideas-match", json!({ "statements": calls[0], "k": 1 }))
            .await;
        let took = started.elapsed();
        // A match past the deadline is recorded, not fatal: the capture is the case's measure.
        let ended = if matched["success"] == true {
            "answered"
        } else {
            assert_eq!(code(&matched), "OUTCOME_UNKNOWN", "{matched}");
            "past the deadline"
        };
        println!(
            "  run {run} {:>9.0} ms {ended}  (load: {})",
            took.as_secs_f64() * 1000.0,
            load()
        );
    }

    println!("Whole capture of {items} items, words alone (deadline {DEADLINE:?}):");
    let mut times = Vec::new();
    for (run, texts) in calls.iter().enumerate() {
        let want = expected(&held_now, texts);
        if run == 0 {
            print!("  warm-up");
        } else {
            print!("  run {run}");
        }
        let took = timed_capture(&fx, texts, &format!("scale-{run}"), &want, false).await;
        if run > 0 {
            times.push(took);
        }
        held_now.extend(texts.iter().map(String::as_str));
    }
    times.sort();
    let median = times[times.len() / 2];
    print!("  replay of run 1");
    let want = vec!["replayed"; items];
    let replay = timed_capture(&fx, &calls[1], "scale-1", &want, true).await;
    println!(
        "Median {:.0} ms of {RUNS}; replay {:.0} ms; deadline {} ms",
        median.as_secs_f64() * 1000.0,
        replay.as_secs_f64() * 1000.0,
        DEADLINE.as_millis()
    );
    assert!(median < DEADLINE, "{median:?}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "whole ideas-capture at 25 000 ideas (#4369); run in release with --ignored --nocapture"]
async fn capture_at_25k() {
    run(25_000).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "whole ideas-capture at 100 000 ideas (#4369); run in release with --ignored --nocapture"]
async fn capture_at_100k() {
    run(100_000).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "whole ideas-capture at 400 000 ideas, 15 a call (#4369, #4534); run in release with --ignored --nocapture"]
async fn capture_at_400k() {
    run(400_000).await;
}
