//! The replacement-at-expiry check of `state_hardening`'s database-clock test, kept here so that
//! file stays under the line limit: coalesced `PgLimitStore::bytes_admit` in
//! `StateClockMode::Database` never returns `Allowed` while overlapping replacement charges keep a
//! byte quota provably full across the first charge's expiry (#4269).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use umbel_store::state::{Admission, LimitStore, StateError};
use umbel_store_postgres::PgLimitStore;

/// Each charge's window. With a replacement every [`CADENCE`], a read sees `Allowed` from a
/// snapshot about `WINDOW_MS - CADENCE` stale, so the window stays short to keep the check
/// sensitive; a stalled replacement is handled by judging gaps, not by a longer window.
const WINDOW_MS: i64 = 400;
/// How often a replacement charge starts.
const CADENCE: Duration = Duration::from_millis(80);
/// How far past the first charge's expiry each attempt keeps replacing.
const PAST_EXPIRY: Duration = Duration::from_millis(400);
/// Slack for the database clock's whole-millisecond stamps and any slew between it and the host's
/// monotonic clock on the one machine both run on.
const MARGIN: Duration = Duration::from_millis(50);
/// Attempts before giving up on holding the quota full at all.
const ATTEMPTS: usize = 6;
const READERS: usize = 8;
const CAP: u64 = 100;

/// One `bytes_add` call: a charge whose database stamp lies between `start` and `end`, and which
/// has committed by `end`.
struct Charge {
    start: Instant,
    end: Instant,
}

fn charge(limits: &PgLimitStore, key: &str) -> Charge {
    let start = Instant::now();
    limits
        .bytes_add(key, CAP, WINDOW_MS, 0)
        .expect("replacement charge");
    Charge {
        start,
        end: Instant::now(),
    }
}

/// One read's call: its snapshot was taken after `start`, and before `end`.
#[derive(Clone, Copy)]
struct Read {
    start: Instant,
    end: Instant,
}

/// What the readers saw: each `Allowed` and `Refused` read, the retryable busy count, and any
/// other error.
#[derive(Default)]
struct Reads {
    allowed: Vec<Read>,
    refused: Vec<Read>,
    busy: usize,
    errors: Vec<String>,
}

/// At most this share of an attempt's reads may answer a retryable busy. A read is busy only once
/// its 64 retries or its 2 s retry window run out (`MAX_ADMIT_RETRIES`, `MAX_ADMIT_RETRY_WINDOW`),
/// and one busy leader answers all of its coalesced followers, so a loaded runner can show a few;
/// more than this is a fault in itself. The original check failed on any busy read.
const MAX_BUSY_SHARE: f64 = 0.05;

/// Runs the scenario until one attempt holds the quota provably full across the first charge's
/// expiry, then asserts that no read which ended inside that coverage returned `Allowed`.
pub(crate) fn expiry_overlap_never_admits(
    readers_store: &Arc<PgLimitStore>,
    writer: &PgLimitStore,
) {
    let window = Duration::from_millis(u64::try_from(WINDOW_MS).expect("positive window"));
    let mut skipped = Vec::with_capacity(ATTEMPTS);
    for attempt in 0..ATTEMPTS {
        // A fresh key per attempt, so an earlier attempt's charges cannot fill this one's quota.
        let key = format!("k-db-expiry-overlap-{attempt}");
        let mut charges = vec![charge(writer, &key)];
        // The first charge may be in force until `first_expiry`; every attempt runs past it.
        let first_expiry = charges[0].end + window;

        let stop = Arc::new(AtomicBool::new(false));
        let reads = Arc::new(Mutex::new(Reads::default()));
        let mut readers = Vec::with_capacity(READERS);
        for _ in 0..READERS {
            let limits = Arc::clone(readers_store);
            let stop = Arc::clone(&stop);
            let reads = Arc::clone(&reads);
            let key = key.clone();
            readers.push(std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let start = Instant::now();
                    let result = limits.bytes_admit(&key, CAP, WINDOW_MS, 0);
                    let read = Read {
                        start,
                        end: Instant::now(),
                    };
                    let mut reads = reads.lock().expect("reads");
                    match result {
                        Ok(Admission::Allowed) => reads.allowed.push(read),
                        Ok(Admission::Refused { .. }) => reads.refused.push(read),
                        Err(StateError::Unavailable {
                            retryable: true, ..
                        }) => reads.busy += 1,
                        Err(err) => {
                            reads.errors.push(format!("{err:?}"));
                            return;
                        }
                    }
                }
            }));
        }
        loop {
            std::thread::sleep(CADENCE);
            charges.push(charge(writer, &key));
            if Instant::now() >= first_expiry + PAST_EXPIRY {
                break;
            }
        }
        stop.store(true, Ordering::Relaxed);
        for reader in readers {
            reader.join().expect("expiry reader");
        }
        let reads = std::mem::take(&mut *reads.lock().expect("reads"));
        assert!(
            reads.errors.is_empty(),
            "bytes_admit failed during the expiry check: {:?}",
            reads.errors
        );

        let answered = reads.allowed.len() + reads.refused.len();
        #[allow(clippy::cast_precision_loss)]
        let busy_share = reads.busy as f64 / (reads.busy + answered).max(1) as f64;
        assert!(
            busy_share <= MAX_BUSY_SHARE,
            "bytes_admit answered a retryable busy to {} of {} reads in attempt {attempt}",
            reads.busy,
            reads.busy + answered
        );

        // Charge `i` covers at least `[start_i, start_i + window)`; charge `i + 1` is in force by
        // `end_{i+1}`. Coverage is proven from the first charge up to the first gap that is not
        // inside a window, so even an attempt with such a gap judges every read before it.
        let first_wide = charges
            .windows(2)
            .position(|pair| pair[1].end.duration_since(pair[0].start) + MARGIN >= window);
        let last_covering = first_wide.unwrap_or(charges.len() - 1);
        let covered_until = charges[last_covering].start + window - MARGIN;
        let wrongly_allowed = reads
            .allowed
            .iter()
            .filter(|read| read.end < covered_until)
            .count();
        let gap = charges
            .windows(2)
            .map(|pair| pair[1].end.duration_since(pair[0].start))
            .max()
            .expect("at least two charges");
        assert_eq!(
            wrongly_allowed, 0,
            "coalesced Database-clock bytes_admit must never return Allowed while overlapping \
             replacement charges keep the quota continuously full across expiry (attempt \
             {attempt}, widest gap {gap:?})"
        );

        // The attempt settles the check only when coverage held to the end and some read took its
        // snapshot after the first charge expired, inside that coverage.
        let judged_from = first_expiry + MARGIN;
        let judged = reads
            .refused
            .iter()
            .filter(|read| read.start > judged_from && read.end < covered_until)
            .count();
        if first_wide.is_some() || judged == 0 {
            skipped.push((gap, judged, reads.busy));
            continue;
        }
        return;
    }
    panic!(
        "no attempt held the quota provably full across the first charge's expiry with reads to \
         judge: every one had a replacement gap within {MARGIN:?} of the {window:?} window or no \
         refused read that started after the first expiry (widest gap, reads judged, busy reads \
         per attempt: {skipped:?}); the runner is too loaded to judge this check"
    );
}
