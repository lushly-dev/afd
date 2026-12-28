//! Group-commit journal append batching and `FOR KEY SHARE` concurrency tests (phase 6
//! specification, §5.3 / D242):
//! - Deterministic single-batch isolation of all per-item error and panic modes (space mismatch,
//!   mismatched `view.seq()`, NUL `traceId`, `view.event` error, `projection.event` Corrupt,
//!   mismatched projected `EventView` seq/journal_seq/space, panicking `line_fn`, panicking
//!   `Projection::entry`), plus NUL-in-access-token parity with embedded
//! - Byte-bounded bulk `unnest` chunking for both `journal` and `events`, Database-clock
//!   timestamp-less entries, and atomic rollback after partial event-chunk insertion
//! - Starvation-freedom (1 batch per drainer) and live PG queued-waiter `StateError::Timeout`
//! - Two-part `share_state_head` (`FOR KEY SHARE`) proof: non-journal state writes proceed while
//!   a journal append holds `FOR NO KEY UPDATE`, while `FOR UPDATE` epoch switch blocks until
//!   `FOR KEY SHARE` releases
//! - `synchronous_commit = off` upgrade to `local` while preserving stronger settings (`remote_write`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde_json::json;
use umbel_store::conformance::suite_projection;
use umbel_store::state::{
    Admission, EventLog, EventView, JournalAppend, JournalEntryView, LimitStore, LineError,
    NonceStore, Projection, StateError,
};
use umbel_store_postgres::{
    PgEventLog, PgPool, PgStateContext, PgStateStores, StateClockMode, TxAccess, TxMode,
    begin_read_tx, begin_write_tx,
};

use crate::state_hardening::{setup_hardening_env, setup_hardening_env_durable};
use crate::support::runtime_tcp_config;

struct ReleaseOnDrop(Option<mpsc::SyncSender<()>>);
impl ReleaseOnDrop {
    fn release(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}
impl Drop for ReleaseOnDrop {
    fn drop(&mut self) {
        self.release();
    }
}

/// Wrapper projection allowing targeted injection of `Projection::entry` panics, `view.event`
/// errors, `projection.event` parse errors, and mismatched `EventView` fields.
struct FaultyProjection {
    inner: Arc<dyn Projection>,
}

struct FaultyEntryView {
    inner: Box<dyn JournalEntryView>,
    mode: &'static str,
}

impl JournalEntryView for FaultyEntryView {
    fn seq(&self) -> u64 {
        self.inner.seq()
    }
    fn space(&self) -> Option<String> {
        self.inner.space()
    }
    fn trace_id(&self) -> Option<&str> {
        self.inner.trace_id()
    }
    fn timestamp_ms(&self) -> Option<i64> {
        self.inner.timestamp_ms()
    }
    fn event(&self, space: &str, event_seq: u64) -> Result<String, LineError> {
        match self.mode {
            "view-event-err" => Err(LineError::Damaged(
                "simulated view.event failure".to_owned(),
            )),
            "ev-parse-err" => Ok("not-valid-event-json".to_owned()),
            "ev-bad-seq" => Ok(json!({
                "faultyOverride": true,
                "seq": event_seq + 50,
                "journalSeq": self.inner.seq(),
                "space": space,
            })
            .to_string()),
            "ev-bad-jseq" => Ok(json!({
                "faultyOverride": true,
                "seq": event_seq,
                "journalSeq": self.inner.seq() + 50,
                "space": space,
            })
            .to_string()),
            "ev-bad-space" => Ok(json!({
                "faultyOverride": true,
                "seq": event_seq,
                "journalSeq": self.inner.seq(),
                "space": "wrong-space",
            })
            .to_string()),
            "ev-missing-space" => Ok(json!({
                "faultyOverride": true,
                "seq": event_seq,
                "journalSeq": self.inner.seq(),
            })
            .to_string()),
            _ => self.inner.event(space, event_seq),
        }
    }
    fn into_any(self: Box<Self>) -> Box<dyn std::any::Any + Send> {
        self.inner.into_any()
    }
}

struct OverrideEventView {
    seq: u64,
    journal_seq: u64,
    space: Option<String>,
    access: Option<Vec<String>>,
}

impl EventView for OverrideEventView {
    fn seq(&self) -> u64 {
        self.seq
    }
    fn journal_seq(&self) -> u64 {
        self.journal_seq
    }
    fn access(&self) -> Option<&[String]> {
        self.access.as_deref()
    }
    fn space(&self) -> Option<&str> {
        self.space.as_deref()
    }
    fn into_any(self: Box<Self>) -> Box<dyn std::any::Any + Send> {
        self
    }
}

impl Projection for FaultyProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        let s = std::str::from_utf8(line).unwrap_or("");
        if s.contains("boom-proj-entry") {
            panic!("boom-proj-entry payload");
        }
        let inner = self.inner.entry(line)?;
        for mode in [
            "view-event-err",
            "ev-parse-err",
            "ev-bad-seq",
            "ev-bad-jseq",
            "ev-bad-space",
            "ev-missing-space",
        ] {
            if s.contains(mode) {
                return Ok(Box::new(FaultyEntryView { inner, mode }));
            }
        }
        Ok(inner)
    }

    fn event(&self, line: &[u8]) -> Result<Box<dyn EventView>, LineError> {
        if line == b"not-valid-event-json" {
            return Err(LineError::Damaged("simulated corrupt event".to_owned()));
        }
        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(line)
            && v.get("faultyOverride").and_then(serde_json::Value::as_bool) == Some(true)
        {
            return Ok(Box::new(OverrideEventView {
                seq: v["seq"].as_u64().unwrap_or(0),
                journal_seq: v["journalSeq"].as_u64().unwrap_or(0),
                space: v
                    .get("space")
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned),
                access: Some(vec!["space".to_owned()]),
            }));
        }
        self.inner.event(line)
    }
}

#[test]
fn deterministic_event_batch_isolation_chunking_rollback_and_starvation_freedom() {
    let (_content, _keyring, _content_admin, _keyring_admin, _pg_kr, ctx, _stores) =
        setup_hardening_env();
    let proj: Arc<dyn Projection> = Arc::new(FaultyProjection {
        inner: suite_projection(),
    });
    let events = Arc::new(
        PgEventLog::new(ctx.clone(), proj).with_queue_wait_timeout(Duration::from_secs(30)),
    );

    // 1. Deterministic single-batch isolation: park lead 1 in `line_fn`, wait until ALL 12
    //    follow-up callers (2 valid siblings bracketing 10 distinct failure/panic modes) are
    //    enrolled in `"alpha"`'s queue, then release lead 1 so all 12 execute in ONE batch.
    let (lead_ent_tx, lead_ent_rx) = mpsc::sync_channel::<()>(1);
    let (lead_rel_tx, lead_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut lead_guard = ReleaseOnDrop(Some(lead_rel_tx));

    let e_lead = Arc::clone(&events);
    let lead_h = std::thread::spawn(move || {
        e_lead.append(JournalAppend::new(
            move |seq| {
                let _ = lead_ent_tx.send(());
                let _ = lead_rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "lead-1",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("alpha".to_owned()),
        ))
    });
    lead_ent_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("lead 1 did not enter line_fn");

    enum CaseKind {
        Valid(&'static str),
        Invalid,
        Corrupt,
        Failed(&'static str),
    }

    type LineBuilder = Box<dyn FnOnce(u64) -> String + Send>;
    let cases: Vec<(CaseKind, LineBuilder)> = vec![
        (
            CaseKind::Valid("valid-before"),
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "valid-before",
                    "access": ["space"],
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Invalid, // projected space mismatch
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "other",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "bad-space",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Invalid, // view.seq() mismatch
            Box::new(|seq| {
                json!({
                    "seq": seq + 99,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "bad-seq",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Invalid, // NUL in traceId
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "nul-trace",
                    "traceId": "abc\u{0000}def",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Invalid, // view.event() failure
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "view-event-err",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Corrupt, // projection.event() parse error
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "ev-parse-err",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Corrupt, // ev_view.seq() mismatch
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "ev-bad-seq",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Corrupt, // ev_view.journal_seq() mismatch
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "ev-bad-jseq",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Corrupt, // ev_view.space() mismatch
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "ev-bad-space",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Corrupt, // ev_view.space() == None
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "ev-missing-space",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Failed("boom-line-fn"),
            Box::new(|_seq| panic!("boom-line-fn")),
        ),
        (
            CaseKind::Failed("boom-proj-entry"),
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "boom-proj-entry",
                })
                .to_string()
            }),
        ),
        (
            CaseKind::Valid("valid-after"), // also exercises NUL in access token (parity with embedded)
            Box::new(|seq| {
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "valid-after",
                    "access": ["space", "principal:human:a\u{0000}b"],
                })
                .to_string()
            }),
        ),
    ];

    let expected_batch = cases.len();
    let mut handles = Vec::with_capacity(expected_batch);
    // Enroll each waiter one by one into `"alpha"`'s FIFO queue while `lead 1` holds the drainer
    // slot, so the batch executes deterministically in `cases` order: `valid-before` (idx 0 ->
    // seq 2), then all 10 failure/panic cases, then `valid-after` (last idx -> seq 3).
    let deadline = Instant::now() + Duration::from_secs(10);
    for (idx, (kind, line_fn)) in cases.into_iter().enumerate() {
        let e = Arc::clone(&events);
        handles.push(std::thread::spawn(move || {
            let res = e.append(JournalAppend::new(line_fn, Some("alpha".to_owned())));
            (idx, kind, res)
        }));
        let want = idx + 1;
        while events.queued_waiters_for_space(Some("alpha")) < want {
            assert!(
                Instant::now() < deadline,
                "waiter {idx} did not enroll within 10s (queued={})",
                events.queued_waiters_for_space(Some("alpha"))
            );
            std::thread::yield_now();
        }
    }
    lead_guard.release();

    assert_eq!(lead_h.join().unwrap().expect("lead 1"), 1);
    let mut valid_before_seq = None;
    let mut valid_after_seq = None;
    for h in handles {
        let (idx, kind, res) = h.join().expect("worker must not unwind");
        match (kind, res) {
            (CaseKind::Valid("valid-before"), Ok(seq)) => valid_before_seq = Some(seq),
            (CaseKind::Valid("valid-after"), Ok(seq)) => valid_after_seq = Some(seq),
            (CaseKind::Invalid, Err(StateError::Invalid(_))) => {}
            (CaseKind::Corrupt, Err(StateError::Corrupt { .. })) => {}
            (CaseKind::Failed(needle), Err(StateError::Failed { message, .. })) => {
                assert!(
                    message.contains(needle),
                    "case {idx}: expected panic payload `{needle}` in `{message}`"
                );
            }
            (_, other) => panic!("case {idx}: unexpected outcome {other:?}"),
        }
    }
    assert_eq!(
        events.max_append_batch_size(),
        expected_batch,
        "all {expected_batch} waiters must have executed together in one deterministic batch"
    );
    assert_eq!(
        valid_before_seq,
        Some(2),
        "valid-before (idx 0) must commit before the invalid/panicking siblings at seq 2"
    );
    assert_eq!(
        valid_after_seq,
        Some(3),
        "valid-after (last idx) must commit after the invalid/panicking siblings at seq 3"
    );
    assert_eq!(events.tail("alpha").expect("tail alpha").seq, 3);
    // Confirm both valid events persisted in FIFO order and the NUL-containing access token on
    // `valid-after` (seq 3) reached `events_batch.rs` without being stripped or rejected.
    let space_reader =
        umbel_store::ReaderFilter::tokens(["space".to_owned()]).expect("space reader");
    let valid_scan = events
        .scan_readable(
            "alpha",
            umbel_store::state::ReadableRange {
                start: 1,
                mark: 0,
                limit: 10,
                head: 3,
            },
            &space_reader,
        )
        .expect("scan_readable seq 2..=3");
    assert_eq!(valid_scan.events.len(), 2);
    assert_eq!(valid_scan.events[0].seq(), 2);
    assert_eq!(
        valid_scan.events[0].access(),
        Some(&["space".to_owned()][..]),
        "valid-before event at seq 2 must preserve its single `space` token"
    );
    assert_eq!(valid_scan.events[1].seq(), 3);
    assert_eq!(
        valid_scan.events[1].access(),
        Some(&["space".to_owned(), "principal:human:a\u{0000}b".to_owned()][..]),
        "valid-after event at seq 3 must preserve its NUL-bearing access token (parity with embedded)"
    );

    // 2. Byte-bounded bulk `unnest` chunking + Database-clock timestamp-less entries:
    //    use a tiny 256-byte chunk budget on a deterministic 4-item batch omitting `"timestamp"`.
    let db_ctx = ctx.clone().with_clock_mode(StateClockMode::Database);
    let chunked = Arc::new(
        PgEventLog::new(db_ctx, suite_projection())
            .with_max_bulk_insert_bytes(256)
            .with_queue_wait_timeout(Duration::from_secs(30)),
    );
    let (c_ent_tx, c_ent_rx) = mpsc::sync_channel::<()>(1);
    let (c_rel_tx, c_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut c_guard = ReleaseOnDrop(Some(c_rel_tx));
    let c_lead_log = Arc::clone(&chunked);
    let c_lead = std::thread::spawn(move || {
        c_lead_log.append(JournalAppend::new(
            move |seq| {
                let _ = c_ent_tx.send(());
                let _ = c_rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "beta",
                    "command": "chunk-lead",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("beta".to_owned()),
        ))
    });
    c_ent_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let mut c_handles = Vec::new();
    for i in 0..4 {
        let log = Arc::clone(&chunked);
        c_handles.push(std::thread::spawn(move || {
            log.append(JournalAppend::new(
                move |seq| {
                    json!({
                        "seq": seq,
                        "space": "beta",
                        "command": format!("chunk-item-{i}"),
                        "payload": "x".repeat(120),
                        "access": ["space"],
                    })
                    .to_string()
                },
                Some("beta".to_owned()),
            ))
        }));
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while chunked.queued_waiters_for_space(Some("beta")) < 4 {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    c_guard.release();
    let mut chunk_seqs = vec![c_lead.join().unwrap().expect("chunk lead")];
    for h in c_handles {
        chunk_seqs.push(h.join().unwrap().expect("chunk item"));
    }
    chunk_seqs.sort_unstable();
    assert_eq!(chunk_seqs, vec![4, 5, 6, 7, 8]);
    let (j_chunks, e_chunks) = chunked.bulk_insert_chunk_counts();
    assert!(
        j_chunks >= 5 && e_chunks >= 5,
        "expected byte-bounded chunk splitting (>=5 chunks for 5 items), got journal={j_chunks} events={e_chunks}"
    );
    assert_eq!(chunked.tail("beta").expect("tail beta").seq, 5);

    // 3. Atomic rollback on DB failure AFTER event chunk 1 inserts: seed a conflicting event row
    //    at seq=2 for fresh space `"rb"` (leaving `event_heads` absent -> next_ev=1), then run a
    //    deterministic 2-item batch with `max_bulk_insert_bytes = 1`: event chunk 1 inserts seq=1
    //    and event chunk 2 hits `ON CONFLICT DO NOTHING` at seq=2 -> BOTH callers get `Conflict`,
    //    and `journal`, `head`, `event_heads`, and `events` roll back atomically!
    let pre_rb_jseq = 8_u64;
    let pool_inner = ctx.pool().inner().clone();
    let s_name = ctx.schema().as_str().to_owned();
    // Commit 1 row on `"rb"` (seq=1), clone its `space_lookup` at seq=3, and then run a 2-item
    // batch (seq=2 succeeds in chunk 1, seq=3 conflicts in chunk 2).
    assert_eq!(
        chunked
            .append(JournalAppend::new(
                |seq| {
                    json!({
                        "seq": seq,
                        "space": "rb",
                        "command": "rb-seed",
                        "access": ["space"],
                    })
                    .to_string()
                },
                Some("rb".to_owned()),
            ))
            .expect("rb seed"),
        pre_rb_jseq + 1
    );
    ctx.pool()
        .runtime()
        .block_on(async move {
            let mut client = pool_inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            // Copy rb's seq=1 event row to seq=3 so chunk 2 of the next 2-item batch conflicts.
            tx.execute(
                &format!(
                    "INSERT INTO {s_name}.events \
                     (space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, wrapped_key, sealed_mirror, sealed_event) \
                     SELECT space_lookup, 3, 999, epoch, trace_id, at_ms, access, wrapped_key, sealed_mirror, sealed_event \
                     FROM {s_name}.events WHERE journal_seq = 9"
                ),
                &[],
            )
            .await
            .expect("insert conflicting seq=3 event");
            tx.commit().await.expect("commit conflict seed");
            Ok(())
        })
        .expect("seed conflict row");

    let rb_log = Arc::new(
        PgEventLog::new(ctx.clone(), suite_projection())
            .with_max_bulk_insert_bytes(1)
            .with_queue_wait_timeout(Duration::from_secs(30)),
    );
    let (r_ent_tx, r_ent_rx) = mpsc::sync_channel::<()>(1);
    let (r_rel_tx, r_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut r_guard = ReleaseOnDrop(Some(r_rel_tx));
    let rb_lead_log = Arc::clone(&rb_log);
    let rb_lead = std::thread::spawn(move || {
        rb_lead_log.append(JournalAppend::new(
            move |seq| {
                let _ = r_ent_tx.send(());
                let _ = r_rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "rb-other",
                    "command": "noop",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("rb-other".to_owned()),
        ))
    });
    r_ent_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("rb-other lead did not enter line_fn");
    r_guard.release();
    assert_eq!(rb_lead.join().unwrap().expect("rb-other"), 10);

    // Now park a 1-item batch on `"rb"`? No — use a 2-item batch on `"rb"` directly by parking
    // a dummy lead on `"rb"` that fails validation (`Invalid`) while 2 valid waiters enroll!
    let (p_ent_tx, p_ent_rx) = mpsc::sync_channel::<()>(1);
    let (p_rel_tx, p_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut p_guard = ReleaseOnDrop(Some(p_rel_tx));
    let rb_park_log = Arc::clone(&rb_log);
    let rb_park = std::thread::spawn(move || {
        rb_park_log.append(JournalAppend::new(
            move |_seq| {
                let _ = p_ent_tx.send(());
                let _ = p_rel_rx.recv();
                "not-json".to_owned()
            },
            Some("rb".to_owned()),
        ))
    });
    p_ent_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let rb_w1 = {
        let log = Arc::clone(&rb_log);
        std::thread::spawn(move || {
            log.append(JournalAppend::new(
                |seq| {
                    json!({
                        "seq": seq,
                        "space": "rb",
                        "command": "rb-w1",
                        "access": ["space"],
                    })
                    .to_string()
                },
                Some("rb".to_owned()),
            ))
        })
    };
    let rb_w2 = {
        let log = Arc::clone(&rb_log);
        std::thread::spawn(move || {
            log.append(JournalAppend::new(
                |seq| {
                    json!({
                        "seq": seq,
                        "space": "rb",
                        "command": "rb-w2",
                        "access": ["space"],
                    })
                    .to_string()
                },
                Some("rb".to_owned()),
            ))
        })
    };
    // Also enqueue a panicking sibling in the SAME failing 3-item batch to verify DB errors only
    // overwrite entries whose writes depended on commit, never earlier per-item rejections!
    let rb_panic = {
        let log = Arc::clone(&rb_log);
        std::thread::spawn(move || {
            log.append(JournalAppend::new(
                |_seq| panic!("boom-in-conflicting-batch"),
                Some("rb".to_owned()),
            ))
        })
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    while rb_log.queued_waiters_for_space(Some("rb")) < 3 {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    p_guard.release();
    assert!(matches!(
        rb_park.join().unwrap(),
        Err(StateError::Invalid(_))
    ));
    assert!(
        matches!(rb_w1.join().unwrap(), Err(StateError::Conflict(_))),
        "w1 in failing batch must observe Conflict"
    );
    assert!(
        matches!(rb_w2.join().unwrap(), Err(StateError::Conflict(_))),
        "w2 in failing batch must observe Conflict"
    );
    match rb_panic.join().unwrap() {
        Err(StateError::Failed { message, .. })
            if message.contains("boom-in-conflicting-batch") => {}
        other => panic!(
            "pre-staging panic must be preserved instead of overwritten by DB Conflict, got {other:?}"
        ),
    }
    // Verify atomic rollback: rb event head stayed at seq=1, no seq=2 event exists, and journal
    // head stayed at 10!
    assert_eq!(rb_log.tail("rb").expect("rb tail after rollback").seq, 1);
    let mut seqs_after_rb = Vec::new();
    rb_log
        .read_journal(0, &mut |e| {
            seqs_after_rb.push(e.seq());
            Ok(())
        })
        .expect("read_journal after rollback");
    assert_eq!(seqs_after_rb, (1..=10).collect::<Vec<u64>>());
    let rb_seq2_count: i64 = {
        let pool_inner = ctx.pool().inner().clone();
        let s_name = ctx.schema().as_str().to_owned();
        ctx.pool()
            .runtime()
            .block_on(async move {
                let mut client = pool_inner.get().await.expect("client");
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let c: i64 = tx
                    .query_one(
                        &format!(
                            "SELECT count(*) FROM {s_name}.events \
                             WHERE space_lookup = (SELECT space_lookup FROM {s_name}.events WHERE journal_seq = 9 LIMIT 1) \
                               AND seq = 2"
                        ),
                        &[],
                    )
                    .await
                    .expect("count seq=2")
                    .get(0);
                tx.commit().await.expect("commit");
                Ok(c)
            })
            .expect("check rolled-back event chunk 1")
    };
    assert_eq!(
        rb_seq2_count, 0,
        "chunk 1's inserted event seq=2 must be rolled back when chunk 2 fails"
    );

    // 4. Starvation-freedom: first drainer returns its committed seq while a second queued caller
    //    blocks indefinitely inside the subsequent batch.
    let (b1_ent_tx, b1_ent_rx) = mpsc::sync_channel::<()>(1);
    let (b1_rel_tx, b1_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut b1_guard = ReleaseOnDrop(Some(b1_rel_tx));
    let (b2_start_tx, b2_start_rx) = mpsc::sync_channel::<()>(1);
    let (b2_rel_tx, b2_rel_rx) = mpsc::sync_channel::<()>(1);
    let (t1_done_tx, t1_done_rx) = mpsc::sync_channel(1);
    let (t2_done_tx, t2_done_rx) = mpsc::sync_channel(1);
    let mut release_guard = ReleaseOnDrop(Some(b2_rel_tx));

    let e1 = Arc::clone(&events);
    let t1 = std::thread::spawn(move || {
        let res = e1.append(JournalAppend::new(
            move |seq| {
                let _ = b1_ent_tx.send(());
                let _ = b1_rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "gamma",
                    "timestamp": "2026-12-01T00:00:01.000Z",
                    "command": "batch1-leader",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("gamma".to_owned()),
        ));
        let _ = t1_done_tx.send(res);
    });
    b1_ent_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let e2 = Arc::clone(&events);
    let t2 = std::thread::spawn(move || {
        let res = e2.append(JournalAppend::new(
            move |seq| {
                let _ = b2_start_tx.send(());
                let _ = b2_rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "gamma",
                    "timestamp": "2026-12-01T00:00:02.000Z",
                    "command": "batch2-blocked",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("gamma".to_owned()),
        ));
        let _ = t2_done_tx.send(res);
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    while events.queued_waiters_for_space(Some("gamma")) < 1 {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    b1_guard.release();
    let b2_entered = b2_start_rx.recv_timeout(Duration::from_secs(5));
    let t1_res = t1_done_rx.recv_timeout(Duration::from_secs(5));
    release_guard.release();
    let t2_res = t2_done_rx.recv_timeout(Duration::from_secs(5));
    b2_entered.expect("t2 did not enter batch 2");
    assert_eq!(t1_res.expect("t1 starved").expect("t1 ok"), 11);
    assert_eq!(t2_res.expect("t2 finished").expect("t2 ok"), 12);
    t1.join().unwrap();
    t2.join().unwrap();

    let spaces = vec!["alpha".to_owned(), "beta".to_owned(), "gamma".to_owned()];
    let consistency = events
        .verify_consistency_snapshot(Some(&spaces), |_| Ok(()))
        .expect("verify_consistency_snapshot");
    assert_eq!(consistency.journal_entries, 12);
    assert!(consistency.journal_error.is_none());
    assert!(consistency.events_error.is_none());
}

#[test]
fn share_state_head_key_share_allows_journal_and_blocks_epoch_switch() {
    let (content, _keyring, _content_admin, _keyring_admin, _pg_kr, ctx, stores) =
        setup_hardening_env();

    // (a) Hold a journal append open inside `line_fn` (which ALREADY holds `<state>.head FOR NO
    //     KEY UPDATE`), and prove non-journal state writes (`NonceStore::consume` and
    //     `LimitStore::hit`, both taking `share_state_head` `FOR KEY SHARE`) commit immediately
    //     while the journal append is still open!
    let (j_ent_tx, j_ent_rx) = mpsc::sync_channel::<()>(1);
    let (j_rel_tx, j_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut j_guard = ReleaseOnDrop(Some(j_rel_tx));
    let events = Arc::clone(&stores.events);
    let j_thread = std::thread::spawn(move || {
        events.append(JournalAppend::new(
            move |seq| {
                let _ = j_ent_tx.send(());
                let _ = j_rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "command": "hold-head-no-key-update",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("alpha".to_owned()),
        ))
    });
    j_ent_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("journal append did not acquire head FOR NO KEY UPDATE");

    let (non_j_tx, non_j_rx) = mpsc::sync_channel::<()>(1);
    let nonces = Arc::clone(&stores.nonces);
    let limits = Arc::clone(&stores.limits);
    let non_j_thread = std::thread::spawn(move || {
        assert!(
            nonces
                .consume("nonce-concurrent-with-journal", 100, 60_000)
                .expect("nonce consume while journal holds head FOR NO KEY UPDATE")
        );
        assert_eq!(
            limits
                .hit("limit-concurrent-with-journal", 10, 60_000, 100)
                .expect("limit hit while journal holds head FOR NO KEY UPDATE"),
            Admission::Allowed
        );
        let _ = non_j_tx.send(());
    });
    non_j_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("non-journal FOR KEY SHARE writes must NOT block behind journal FOR NO KEY UPDATE");
    non_j_thread.join().unwrap();
    j_guard.release();
    assert_eq!(j_thread.join().unwrap().expect("journal commit"), 1);

    // (b) Hold `<state>.head FOR KEY SHARE` open in a pinned transaction and verify via `pg_locks`
    //     (`NOT granted`) that `begin_epoch_now()` (`FOR UPDATE`) blocks until `FOR KEY SHARE` is
    //     released, then completes cleanly!
    let (ks_held_tx, ks_held_rx) = mpsc::sync_channel::<()>(1);
    let (ks_rel_tx, ks_rel_rx) = mpsc::sync_channel::<()>(1);
    let mut ks_guard = ReleaseOnDrop(Some(ks_rel_tx));
    let pool_inner = ctx.pool().inner().clone();
    let s_name = ctx.schema().as_str().to_owned();
    let rt = Arc::clone(ctx.pool().runtime());
    let ks_thread = std::thread::spawn(move || {
        rt.block_on(async move {
            let mut client = pool_inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            tx.query_one(
                &format!("SELECT id FROM {s_name}.head WHERE id = 1 FOR KEY SHARE"),
                &[],
            )
            .await
            .expect("lock head FOR KEY SHARE");
            let _ = ks_held_tx.send(());
            let _ = std::thread::spawn(move || ks_rel_rx.recv()).join();
            tx.commit().await.expect("release FOR KEY SHARE");
            Ok(())
        })
        .expect("key share holder")
    });
    ks_held_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("FOR KEY SHARE tx did not start");

    let epoch_ctx = ctx.clone();
    let epoch_thread = std::thread::spawn(move || epoch_ctx.key_admin().begin_epoch_now());

    // Poll `pg_locks` + `pg_stat_activity` as superuser until the `FOR UPDATE` head lock waits
    // (`NOT granted` on the row's transactionid/tuple lock).
    let head_rel = format!("{}.head", ctx.schema().as_str());
    let wait_sql = format!(
        "SELECT count(*) FROM pg_locks l \
         JOIN pg_stat_activity a ON a.pid = l.pid \
         WHERE NOT l.granted \
           AND a.query LIKE '%{head_rel}%FOR UPDATE%';"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_waiting = false;
    while Instant::now() < deadline {
        let out = content
            .run_sql_socket(content.superuser(), content.database(), &wait_sql)
            .expect("query pg_locks");
        if out.trim().parse::<i64>().unwrap_or(0) >= 1 {
            saw_waiting = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    ks_guard.release();
    ks_thread.join().unwrap();
    let new_epoch = epoch_thread
        .join()
        .unwrap()
        .expect("begin_epoch_now after release");
    assert!(
        saw_waiting,
        "FOR UPDATE epoch switch must wait (`NOT granted` in pg_locks) while FOR KEY SHARE is held"
    );
    assert!(new_epoch >= 2);
}

#[test]
fn journal_append_enforces_synchronous_commit_local_and_honors_queue_timeout() {
    let (content, _keyring, _content_admin, _keyring_admin, _pg_kr, ctx, _stores) =
        setup_hardening_env_durable();
    let runtime_user = content.runtime().user().to_owned();

    // (a) With role default `synchronous_commit = off`, journal append MUST upgrade
    //     transaction-locally to `local` (guaranteeing local WAL flush before `Ok(seq)`).
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("ALTER ROLE \"{runtime_user}\" SET synchronous_commit = off;"),
        )
        .expect("set role synchronous_commit = off");
    let pool_off = PgPool::connect_runtime(runtime_tcp_config(&content)).expect("connect off pool");
    let session_setting: String = pool_off
        .runtime()
        .block_on({
            let inner = pool_off.inner().clone();
            async move {
                let c = inner.get().await.expect("client");
                let r = c
                    .query_one("SHOW synchronous_commit", &[])
                    .await
                    .expect("SHOW synchronous_commit");
                Ok(r.get::<_, String>(0))
            }
        })
        .expect("read session synchronous_commit");
    assert_eq!(session_setting, "off");

    let ctx_off = PgStateContext::new(
        pool_off,
        Arc::clone(ctx.keyring()),
        "pg".to_owned(),
        ctx.schema().clone(),
        24,
    );
    let stores_off = PgStateStores::new(ctx_off, suite_projection());
    assert_eq!(
        stores_off
            .events
            .append(JournalAppend::new(
                |seq| {
                    json!({
                        "seq": seq,
                        "space": "alpha",
                        "timestamp": "2026-12-01T00:00:00.000Z",
                        "command": "sync-off-upgrade",
                        "access": ["space"],
                    })
                    .to_string()
                },
                Some("alpha".to_owned()),
            ))
            .expect("append under off default"),
        1
    );
    assert_eq!(
        stores_off.events.last_synchronous_commit().as_deref(),
        Some("local"),
        "journal tx must upgrade synchronous_commit=off to local"
    );

    // (b) Stronger server/role settings (e.g. `remote_write`) MUST be preserved untouched.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("ALTER ROLE \"{runtime_user}\" SET synchronous_commit = remote_write;"),
        )
        .expect("set role synchronous_commit = remote_write");
    let pool_rw =
        PgPool::connect_runtime(runtime_tcp_config(&content)).expect("connect remote_write pool");
    let ctx_rw = PgStateContext::new(
        pool_rw,
        Arc::clone(ctx.keyring()),
        "pg".to_owned(),
        ctx.schema().clone(),
        24,
    );
    let stores_rw = PgStateStores::new(ctx_rw, suite_projection());
    assert_eq!(
        stores_rw
            .events
            .append(JournalAppend::new(
                |seq| {
                    json!({
                        "seq": seq,
                        "space": "alpha",
                        "timestamp": "2026-12-01T00:00:01.000Z",
                        "command": "sync-remote-write",
                        "access": ["space"],
                    })
                    .to_string()
                },
                Some("alpha".to_owned()),
            ))
            .expect("append under remote_write"),
        2
    );
    assert_eq!(
        stores_rw.events.last_synchronous_commit().as_deref(),
        Some("remote_write"),
        "journal tx must preserve stronger synchronous_commit settings"
    );

    // (c) Live PostgreSQL queued-waiter timeout cancels atomically without committing later.
    let timed_log = Arc::new(
        PgEventLog::new(ctx, suite_projection()).with_queue_wait_timeout(Duration::from_millis(80)),
    );
    let (ent_tx, ent_rx) = mpsc::sync_channel::<()>(1);
    let (rel_tx, rel_rx) = mpsc::sync_channel::<()>(1);
    let mut guard = ReleaseOnDrop(Some(rel_tx));
    let l1 = Arc::clone(&timed_log);
    let lead = std::thread::spawn(move || {
        l1.append(JournalAppend::new(
            move |seq| {
                let _ = ent_tx.send(());
                let _ = rel_rx.recv();
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:02.000Z",
                    "command": "stalled-lead",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("alpha".to_owned()),
        ))
    });
    ent_rx.recv_timeout(Duration::from_secs(5)).unwrap();

    let timed_out_ran = Arc::new(AtomicBool::new(false));
    let ran_flag = Arc::clone(&timed_out_ran);
    let err = timed_log
        .append(JournalAppend::new(
            move |seq| {
                ran_flag.store(true, Ordering::SeqCst);
                json!({
                    "seq": seq,
                    "space": "alpha",
                    "timestamp": "2026-12-01T00:00:03.000Z",
                    "command": "timed-out-waiter",
                    "access": ["space"],
                })
                .to_string()
            },
            Some("alpha".to_owned()),
        ))
        .expect_err("waiter must time out while lead is stalled");
    assert!(matches!(err, StateError::Timeout { store: "events" }));

    guard.release();
    assert_eq!(lead.join().unwrap().expect("lead commit"), 3);
    assert!(
        !timed_out_ran.load(Ordering::SeqCst),
        "timed-out waiter must not run or commit after timeout"
    );
    assert_eq!(timed_log.tail("alpha").expect("tail alpha").seq, 3);
}
