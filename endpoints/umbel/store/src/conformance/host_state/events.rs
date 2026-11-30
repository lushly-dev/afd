//! Group `state_events` (phase 6 section 3.3, as the amended `EventLog` stands): journal `seq`s
//! dense and in commit order across handles and processes; an entry and its space's mark (or
//! event) committed together or neither, a writer killed among its appends included; catch-up
//! writing each entry's event once, numbered densely in journal order, under appends from
//! several handles; `rebuild` giving what catch-up gives; a catch-up killed part-way finished by
//! the next; and section 3.2's rule for the reads under three readers.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};

use super::projection::{ENV_PAUSE_AT, PAUSED_LINE, entry, line_of, payload_of};
use super::{StateCtx, StateEnv, StateStores, children};
use crate::conformance::v4::{Running, say};
use crate::conformance::{CaseResult, ENV_COUNT, ENV_ID, ensure, ensure_eq, pass, reader, skip};
use crate::state::{EventLog, ReadableRange};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    (
        "journal_seqs_are_dense_in_commit_order_across_handles",
        dense,
    ),
    ("an_entry_and_its_spaces_event_commit_together", together),
    ("catch_up_writes_each_event_once_under_appends", catch_up),
    ("rebuild_gives_what_catch_up_gives", rebuild),
    (
        "a_catch_up_killed_part_way_is_finished_by_the_next",
        killed_catch_up,
    ),
    ("unreadable_events_change_no_readers_results", readers),
];

const MAIN: &str = "main";
const OTHER: &str = "other";

/// Every journal entry the log holds: `(seq, space, payload)`, in the order it visits them.
fn journal(log: &dyn EventLog) -> Result<Vec<(u64, Option<String>, String)>, String> {
    let mut out = Vec::new();
    log.read_journal(0, &mut |view| {
        out.push(payload_of(view));
        Ok(())
    })
    .sctx("read_journal")?;
    Ok(out)
}

/// Every event of `space`: `(seq, journalSeq, line)`.
fn events(log: &dyn EventLog, space: &str) -> Result<Vec<(u64, u64, String)>, String> {
    let tail = log.tail(space).sctx("tail")?;
    let mut out = Vec::new();
    let mut after = 0;
    while after < tail.seq {
        let page = log
            .read_events(space, after, 500, tail.seq)
            .sctx("read_events")?;
        if page.is_empty() {
            break;
        }
        for event in page {
            let (seq, journal_seq) = (event.seq(), event.journal_seq());
            ensure(seq > after, "a page of events does not move past `after`")?;
            after = seq;
            out.push((seq, journal_seq, line_of(event)));
        }
    }
    Ok(out)
}

/// Each space's stream is dense from 1, and projects exactly the journal's entries for it, once
/// each, in journal order.
fn streams_agree(log: &dyn EventLog, spaces: &[&str]) -> Result<(), String> {
    let entries = journal(log)?;
    for space in spaces {
        let expected: Vec<u64> = entries
            .iter()
            .filter(|(_, s, _)| s.as_deref() == Some(space))
            .map(|(seq, _, _)| *seq)
            .collect();
        let stream = events(log, space)?;
        ensure_eq(
            stream.iter().map(|(seq, _, _)| *seq).collect::<Vec<_>>(),
            (1..=stream.len() as u64).collect::<Vec<_>>(),
            &format!("`{space}`'s events are dense"),
        )?;
        ensure_eq(
            stream.iter().map(|(_, j, _)| *j).collect::<Vec<_>>(),
            expected,
            &format!("`{space}`'s events are its journal entries, once each, in order"),
        )?;
    }
    Ok(())
}

fn append_all(
    log: &dyn EventLog,
    name: &str,
    count: usize,
    space: Option<&str>,
) -> Result<Vec<u64>, String> {
    (0..count)
        .map(|n| {
            log.append(entry(&format!("{name}-{n}"), space, None))
                .sctx("append")
        })
        .collect()
}

/// The `append` child: `ENV_COUNT` entries for [`MAIN`], saying each `seq`.
pub(super) fn append_child(stores: &StateStores) -> Result<(), String> {
    let name = std::env::var(ENV_ID).unwrap_or_else(|_| "child".to_owned());
    let count: u64 = std::env::var(ENV_COUNT)
        .ok()
        .and_then(|c| c.parse().ok())
        .unwrap_or(u64::MAX);
    for n in 0..count {
        let seq = stores
            .events
            .append(entry(&format!("{name}-{n}"), Some(MAIN), None))
            .sctx("append")?;
        say(&format!("UMBEL-SEQ {seq} {name}-{n}"))?;
    }
    Ok(())
}

/// The `catch-up` child: say it is open, then catch [`MAIN`] up.
/// The `catch-up` child: catch [`MAIN`] up, its projection stopping at the entry
/// [`ENV_PAUSE_AT`] names until it is killed; `UMBEL-WHOLE` if it never got there.
pub(super) fn catch_up_child(stores: &StateStores) -> Result<(), String> {
    stores.events.catch_up(MAIN).sctx("catch_up")?;
    say("UMBEL-WHOLE")
}

fn dense(env: &StateEnv<'_>) -> CaseResult {
    let (dir, stores) = env.fresh()?;
    let handles = [env.open(dir.path())?, env.open(dir.path())?];
    let spawned = std::thread::scope(|scope| -> Result<Vec<Vec<u64>>, String> {
        let threads: Vec<_> = handles
            .iter()
            .zip(["a", "b"])
            .map(|(h, name)| scope.spawn(move || append_all(&*h.events, name, 40, Some(MAIN))))
            .collect();
        let child = children(
            env,
            dir.path(),
            "append",
            1,
            &[(ENV_ID, "c"), (ENV_COUNT, "40")],
        )?;
        let mut out = Vec::new();
        for thread in threads {
            out.push(
                thread
                    .join()
                    .map_err(|_| "an appending thread panicked".to_owned())??,
            );
        }
        if let Some(lines) = child {
            for lines in lines {
                out.push(
                    lines
                        .iter()
                        .filter_map(|l| l.strip_prefix("UMBEL-SEQ "))
                        .filter_map(|l| l.split(' ').next()?.parse().ok())
                        .collect(),
                );
            }
        }
        Ok(out)
    })?;
    let mut every = Vec::new();
    for seqs in &spawned {
        ensure(
            seqs.windows(2).all(|w| w[0] < w[1]),
            "one appender's entries take increasing seqs",
        )?;
        every.extend(seqs.iter().copied());
    }
    every.sort_unstable();
    let total = every.len() as u64;
    ensure_eq(
        every,
        (1..=total).collect::<Vec<_>>(),
        "seqs are dense across handles",
    )?;
    let entries = journal(&*stores.events)?;
    ensure_eq(
        entries.iter().map(|(seq, _, _)| *seq).collect::<Vec<_>>(),
        (1..=total).collect::<Vec<_>>(),
        "the journal holds every entry, in seq order",
    )?;
    ensure(
        entries.iter().all(|(_, s, _)| s.as_deref() == Some(MAIN)),
        "each entry's line as the log was handed it",
    )?;
    pass()
}

fn together(env: &StateEnv<'_>) -> CaseResult {
    let (dir, stores) = env.fresh()?;
    let log = &*stores.events;
    for n in 0..10 {
        let space = match n % 3 {
            0 => Some(MAIN),
            1 => Some(OTHER),
            _ => None,
        };
        log.append(entry(&format!("e-{n}"), space, None))
            .sctx("append")?;
    }
    log.catch_up_pending(&[MAIN.to_owned(), OTHER.to_owned()])
        .sctx("catch_up_pending")?;
    streams_agree(log, &[MAIN, OTHER])?;
    // A writer killed among its appends: whatever entry it left, its event (or its pending
    // mark) committed with it, so catching up what is pending (never a whole repair) agrees.
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    let mut child = Running::spawn(spawn, dir.path(), "state-append", &[(ENV_ID, "k")])?;
    child.send("go")?;
    for _ in 0..5 {
        child.expect("UMBEL-SEQ")?;
    }
    let (_, lines) = child.kill()?;
    let reopened = env.open(dir.path())?;
    reopened
        .events
        .catch_up_pending(&[MAIN.to_owned(), OTHER.to_owned()])
        .sctx("catch_up_pending")?;
    streams_agree(&*reopened.events, &[MAIN, OTHER])?;
    // Every append it was answered is in the journal, under the seq it was given.
    let held: BTreeSet<(u64, String)> = journal(&*reopened.events)?
        .into_iter()
        .map(|(seq, _, payload)| (seq, payload))
        .collect();
    for line in lines.iter().filter_map(|l| l.strip_prefix("UMBEL-SEQ ")) {
        let (seq, payload) = line.split_once(' ').ok_or("a malformed child line")?;
        let seq: u64 = seq.parse().map_err(|e| format!("a bad seq: {e}"))?;
        ensure(
            held.contains(&(seq, payload.to_owned())),
            &format!("the answered append {seq} ({payload}) is not in the journal"),
        )?;
    }
    pass()
}

fn catch_up(env: &StateEnv<'_>) -> CaseResult {
    let (dir, stores) = env.fresh()?;
    let handles = [env.open(dir.path())?, env.open(dir.path())?];
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| -> Result<(), String> {
        let catcher = scope.spawn(|| -> Result<(), String> {
            while !done.load(Ordering::SeqCst) {
                stores.events.catch_up(MAIN).sctx("catch_up")?;
            }
            Ok(())
        });
        let threads: Vec<_> = handles
            .iter()
            .zip(["a", "b"])
            .map(|(h, name)| scope.spawn(move || append_all(&*h.events, name, 50, Some(MAIN))))
            .collect();
        let mut failure = None;
        for thread in threads {
            if let Err(why) = thread
                .join()
                .map_err(|_| "a thread panicked".to_owned())
                .and_then(|r| r)
            {
                failure = Some(why);
            }
        }
        done.store(true, Ordering::SeqCst);
        catcher
            .join()
            .map_err(|_| "the catching-up thread panicked".to_owned())??;
        failure.map_or(Ok(()), Err)
    })?;
    let caught = stores.events.catch_up(MAIN).sctx("the last catch_up")?;
    ensure_eq(caught.events, 100, "every entry's event")?;
    ensure_eq(
        stores.events.catch_up(MAIN).sctx("again")?.projected,
        0,
        "written once",
    )?;
    streams_agree(&*stores.events, &[MAIN])?;
    let tail = stores.events.tail(MAIN).sctx("tail")?;
    ensure_eq((tail.seq, tail.journal_seq), (100, 100), "the tail")?;
    pass()
}

fn rebuild(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, stores) = env.fresh()?;
    let log = &*stores.events;
    for n in 0..30 {
        let space = if n % 2 == 0 { Some(MAIN) } else { Some(OTHER) };
        let access: Option<&[&str]> = (n % 3 == 0).then_some(&["principal:human:ada"]);
        log.append(entry(&format!("r-{n}"), space, access))
            .sctx("append")?;
    }
    let spaces = [MAIN.to_owned(), OTHER.to_owned()];
    log.repair(&spaces).sctx("repair")?;
    let before: Vec<_> = spaces
        .iter()
        .map(|s| events(log, s))
        .collect::<Result<_, _>>()?;
    let counts = log.rebuild(&spaces, &spaces).sctx("rebuild")?;
    ensure_eq(counts, vec![15, 15], "the rebuilt counts")?;
    let after: Vec<_> = spaces
        .iter()
        .map(|s| events(log, s))
        .collect::<Result<_, _>>()?;
    ensure_eq(
        after,
        before,
        "a rebuild gives what catch-up gave, line for line",
    )?;
    pass()
}

fn killed_catch_up(env: &StateEnv<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    const BATCH: u64 = 400;
    let (dir, stores) = env.fresh()?;
    // A log that projects on its own may finish a batch before the child gets to it: its stream
    // is then checked whole, and the kill tried on another batch.
    let mut attempt = 0_u64;
    let (child, before, caught, pause, entries) = loop {
        attempt += 1;
        let entries = BATCH * attempt;
        append_all(
            &*stores.events,
            &format!("many-{attempt}"),
            BATCH as usize,
            Some(MAIN),
        )?;
        let before = events(&*stores.events, MAIN)?;
        let caught = before.len() as u64;
        if caught == entries {
            // A log that writes each event with its entry has nothing to catch up.
            streams_agree(&*stores.events, &[MAIN])?;
            return pass();
        }
        // Killed while its projection builds the event of an entry half-way through what is
        // pending (a log may have caught some of it up already).
        let pause = caught + (entries - caught).div_ceil(2);
        let pause_at = pause.to_string();
        let mut child = Running::spawn(
            spawn,
            dir.path(),
            "state-catch-up",
            &[(ENV_PAUSE_AT, &pause_at)],
        )?;
        let said = child.next()?;
        if said.as_deref() == Some("UMBEL-WHOLE") {
            let (ok, _, stderr) = child.finish()?;
            ensure(ok, &format!("the catch-up child failed: {stderr}"))?;
            streams_agree(&*stores.events, &[MAIN])?;
            if attempt == 3 {
                // It projected each batch first every time: legal, and its streams agree.
                return pass();
            }
            continue;
        }
        break (child, before, caught, pause, (said, entries));
    };
    let (said, entries) = entries;
    let (running, _) = child.kill()?;
    ensure_eq(
        said,
        Some(format!("{PAUSED_LINE} {pause}")),
        "the catch-up builds each pending event through the projection, the paused one's included",
    )?;
    ensure(running, "the catch-up child was killed part-way")?;
    let reopened = env.open(dir.path())?;
    // The stream on reopen is a dense prefix: the killed child wrote nothing from the paused
    // entry on, though a log that projects on its own may have gone on since the reopen.
    let partial = events(&*reopened.events, MAIN)?;
    ensure_eq(
        partial
            .iter()
            .map(|(seq, j, _)| (*seq, *j))
            .collect::<Vec<_>>(),
        (1..=partial.len() as u64)
            .map(|n| (n, n))
            .collect::<Vec<_>>(),
        "a killed catch-up leaves a dense prefix",
    )?;
    // Nothing that stood before was lost; a log that projects on its own (on open, say) may have
    // gone on since, in any number of steps, so any dense prefix up to the whole batch is one
    // the next catch-up finishes.
    ensure(
        partial.len() as u64 >= caught && partial.len() as u64 <= entries,
        &format!(
            "a killed catch-up keeps what stood before: {} events, {caught} before, {entries} entries",
            partial.len()
        ),
    )?;
    ensure_eq(
        partial[..caught as usize].to_vec(),
        before,
        "the events that stood before the catch-up are unchanged",
    )?;
    // The next catch-up of what is pending finishes it, from what it left.
    reopened
        .events
        .catch_up_pending(&[MAIN.to_owned()])
        .sctx("catch_up_pending")?;
    streams_agree(&*reopened.events, &[MAIN])?;
    ensure_eq(
        events(&*reopened.events, MAIN)?.len() as u64,
        entries,
        "finished by the next",
    )?;
    pass()
}

/// What one reader reads of [`MAIN`] up to `head`.
fn reader_view(
    log: &dyn EventLog,
    reader: &crate::ReaderFilter,
    head: u64,
) -> Result<String, String> {
    let scan = log
        .scan_readable(
            MAIN,
            ReadableRange {
                start: 0,
                mark: head,
                limit: 500,
                head,
            },
            reader,
        )
        .sctx("scan_readable")?;
    let seqs: Vec<u64> = scan.events.iter().map(|e| e.seq()).collect();
    let (cursor, readable_head, marked) = (scan.cursor, scan.head, scan.marked);
    let lines: Vec<String> = scan.events.into_iter().map(line_of).collect();
    let page = log
        .scan_readable(
            MAIN,
            ReadableRange {
                start: 2,
                mark: 3,
                limit: 2,
                head,
            },
            reader,
        )
        .sctx("a page")?;
    Ok(format!(
        "{seqs:?} {cursor} {readable_head} {marked}\n{lines:?}\n{:?} {} {} {}\n{} {:?}",
        page.events.iter().map(|e| e.seq()).collect::<Vec<_>>(),
        page.cursor,
        page.head,
        page.marked,
        log.last_readable_at(MAIN, head, reader)
            .sctx("last_readable_at")?,
        log.count_readable(MAIN, head, reader)
            .sctx("count_readable")?,
    ))
}

fn readers(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, stores) = env.fresh()?;
    let log = &*stores.events;
    let ada: &[&str] = &["principal:human:ada"];
    let bo: &[&str] = &["principal:human:bo"];
    let both: &[&str] = &["principal:human:ada", "principal:human:bo"];
    let eng: &[&str] = &["group:eng"];
    let shapes: [Option<&[&str]>; 6] =
        [None, Some(ada), Some(both), Some(bo), Some(eng), Some(ada)];
    for (n, access) in shapes.iter().enumerate() {
        log.append(entry(&format!("v-{n}"), Some(MAIN), *access))
            .sctx("append")?;
    }
    log.catch_up(MAIN).sctx("catch_up")?;
    let three = [
        reader(&["principal:human:ada"]),
        reader(&["principal:human:bo"]),
        reader(&["group:eng"]),
    ];
    let head = log.tail(MAIN).sctx("tail")?.seq;
    let before: Vec<String> = three
        .iter()
        .map(|r| reader_view(log, r, head))
        .collect::<Result<_, _>>()?;
    // Events none of them can read, appended after: their positions and pages do not move.
    for n in 0..20 {
        log.append(entry(&format!("h-{n}"), Some(MAIN), Some(&["group:sec"])))
            .sctx("append")?;
    }
    log.catch_up(MAIN).sctx("catch_up")?;
    let new_head = log.tail(MAIN).sctx("tail")?.seq;
    ensure_eq(new_head, head + 20, "the operator's head moves")?;
    for (n, r) in three.iter().enumerate() {
        ensure_eq(
            reader_view(log, r, new_head)?,
            before[n].clone(),
            &format!("reader {n}'s events, positions and counts"),
        )?;
    }
    let seen: BTreeSet<String> = before.into_iter().collect();
    ensure_eq(seen.len(), 3, "each reader reads its own")?;
    pass()
}
