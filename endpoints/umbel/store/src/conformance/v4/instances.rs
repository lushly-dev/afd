//! Group `instances` (phase 6 section 3.3): the `concurrency` cases with each writer holding its
//! own handle on the space (its own connections and caches): a reader on one handle sees
//! another's commits on its next call, revisions stay dense and in commit order across handles
//! and processes, and one index writer holds the space at a time. And section 3.1's rule for the
//! caller: a store called from an async task is refused, never blocking the runtime.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

use super::super::child::{ENV_COUNT, ENV_ID, WROTE_PREFIX};
use super::super::memory::{ADA, P_ADA};
use super::super::{
    CaseResult, Ctx, Env, ensure, ensure_eq, everyone, pass, reader, samples, skip,
};
use super::Running;
use super::corpus::{self, Reads};
use crate::memory::{AsOf, ReadFlags};
use crate::{Expect, ReaderFilter, StoreError};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    ("a_commit_on_one_handle_is_read_on_another", visibility),
    (
        "handles_in_threads_write_densely_in_commit_order",
        dense_threads,
    ),
    ("memory_handles_write_densely", dense_memory),
    ("processes_write_densely_as_a_handle_reads", dense_processes),
    ("one_index_writer_at_a_time_across_handles", index_writers),
    ("a_call_from_an_async_task_is_refused", async_refused),
];

const PER_WRITER: usize = 60;

fn visibility(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let other = env.reopen(f.dir.path())?;
    let reads = Reads {
        index: true,
        memory: true,
    };
    // The second handle reads first, so whatever it caches is from before the writes.
    let empty = corpus::views(&other, reads)?;
    corpus::write(&f.stores)?;
    let written = corpus::views(&f.stores, reads)?;
    ensure(empty != written, "the corpus is readable")?;
    ensure_eq(
        corpus::views(&other, reads)?,
        written.clone(),
        "the other handle's next reads",
    )?;
    // And back: a write on the second handle is read on the first.
    let id = corpus::DOCUMENTS[0].0;
    other
        .documents
        .put_document(
            samples::document(id, &["space"], "changed", "t"),
            Expect::Any,
        )
        .ctx("a write on the other handle")?;
    let doc = f
        .stores
        .documents
        .get_document(id, &everyone())
        .ctx("get_document")?
        .ok_or("the first handle lost the document")?;
    ensure_eq(
        doc.bytes.as_slice(),
        b"changed".as_slice(),
        "the first handle's read",
    )?;
    if let (Some(index), Some(other_index)) = (&f.stores.index, &other.index) {
        let head = other.documents.head().ctx("head")?;
        let mut writer = other_index.writer().ctx("writer")?;
        writer
            .replace(
                &id.to_owned(),
                vec![samples::chunk(id, 0, "Changed", "changed body", &["space"])],
            )
            .ctx("replace")?;
        writer.commit(head).ctx("commit")?;
        ensure_eq(
            index.applied().ctx("applied")?,
            head,
            "the first handle's applied",
        )?;
        let chunks = index.chunks(id, &everyone()).ctx("chunks")?;
        ensure_eq(
            chunks.iter().map(|c| c.body.as_str()).collect::<Vec<_>>(),
            vec!["changed body"],
            "the first handle's chunks",
        )?;
    }
    if let (Some(memory), Some(other_memory)) = (&f.stores.memory, &other.memory) {
        other_memory
            .write(samples::memory_batch(
                samples::MEMORY_AT,
                vec![samples::memory_entry(
                    50,
                    ADA,
                    &[P_ADA],
                    "Other",
                    "from the other handle",
                )],
            ))
            .ctx("a memory write on the other handle")?;
        let at = samples::MEMORY_AT + 1;
        let record = memory
            .get(
                &samples::memory_id(50),
                AsOf::at(at),
                ReadFlags::at(at),
                &reader(&[P_ADA]),
            )
            .ctx("memory get")?;
        ensure(
            record.is_some(),
            "the first handle reads the other's memory",
        )?;
    }
    pass()
}

fn dense_threads(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let handles = [env.reopen(f.dir.path())?, env.reopen(f.dir.path())?];
    let watcher = &*f.stores.documents;
    let done = AtomicBool::new(false);
    let result = std::thread::scope(|scope| -> Result<Vec<Vec<u64>>, String> {
        let reader = scope.spawn(|| -> Result<(), String> {
            let derivation = ReaderFilter::derivation();
            let mut after = 0;
            let mut drained: Option<std::time::Instant> = None;
            loop {
                let finished = done.load(Ordering::SeqCst);
                for change in watcher
                    .changes(after, 1000, &derivation, None)
                    .ctx("changes")?
                {
                    ensure_eq(change.rev, after + 1, "revisions read on a third handle")?;
                    after = change.rev;
                    let doc = watcher
                        .get_document(&change.target, &derivation)
                        .ctx("get_document")?
                        .ok_or_else(|| format!("revision {} without its document", change.rev))?;
                    ensure_eq(doc.rev, change.rev, "the document's revision")?;
                }
                if finished {
                    let head = watcher.head().ctx("head")?;
                    if head == after {
                        return Ok(());
                    }
                    // Once the writers are done, the rest must come out, and soon.
                    let since = drained.get_or_insert_with(std::time::Instant::now);
                    ensure(
                        since.elapsed() < std::time::Duration::from_secs(30),
                        &format!("the third handle stops at revision {after} of head {head}"),
                    )?;
                }
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        });
        let writers: Vec<_> = handles
            .iter()
            .zip(["a", "b"])
            .map(|(stores, name)| {
                scope.spawn(move || -> Result<Vec<u64>, String> {
                    let mut revs = Vec::new();
                    for n in 0..PER_WRITER {
                        let id = format!("{name}/doc-{n:03}");
                        let meta = stores
                            .documents
                            .put_document(
                                samples::document(&id, &["space"], &id, "t"),
                                Expect::Absent,
                            )
                            .ctx("put_document")?;
                        revs.push(meta.rev);
                    }
                    Ok(revs)
                })
            })
            .collect();
        let mut all = Vec::new();
        let mut failure = None;
        for writer in writers {
            match writer.join() {
                Ok(Ok(revs)) => all.push(revs),
                Ok(Err(why)) => failure = Some(why),
                Err(_) => failure = Some("a writer thread panicked".to_owned()),
            }
        }
        done.store(true, Ordering::SeqCst);
        let read = reader
            .join()
            .map_err(|_| "the reader thread panicked".to_owned())?;
        if let Some(why) = failure {
            return Err(why);
        }
        read?;
        Ok(all)
    })?;
    let mut every: Vec<u64> = Vec::new();
    for revs in &result {
        ensure(
            revs.windows(2).all(|w| w[0] < w[1]),
            "a handle's own commits take increasing revisions",
        )?;
        every.extend(revs);
    }
    every.sort_unstable();
    ensure_eq(
        every,
        (1..=(PER_WRITER as u64 * 2)).collect::<Vec<_>>(),
        "revisions are dense across handles",
    )?;
    pass()
}

fn dense_memory(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(watcher) = f.stores.memory.clone() else {
        return skip("the backend's stores carry no memory store");
    };
    let handles = [env.reopen(f.dir.path())?, env.reopen(f.dir.path())?];
    let revs = std::thread::scope(|scope| -> Result<Vec<u64>, String> {
        let writers: Vec<_> = handles
            .iter()
            .zip([1000_u64, 2000])
            .map(|(stores, base)| {
                scope.spawn(move || -> Result<Vec<u64>, String> {
                    let memory = stores.memory.as_ref().ok_or("no memory store")?;
                    let mut revs = Vec::new();
                    for n in 0..20 {
                        let entry = samples::memory_entry(
                            base + n,
                            ADA,
                            &[P_ADA],
                            &format!("Handle {base} {n}"),
                            &format!("written on handle {base}, number {n}"),
                        );
                        let receipt = memory
                            .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
                            .ctx("memory write")?;
                        revs.push(receipt.to_rev.ok_or("a write took no revision")?);
                    }
                    Ok(revs)
                })
            })
            .collect();
        let mut all = Vec::new();
        for writer in writers {
            let revs = writer
                .join()
                .map_err(|_| "a writer thread panicked".to_owned())??;
            ensure(
                revs.windows(2).all(|w| w[0] < w[1]),
                "a handle's own memory writes take increasing revisions",
            )?;
            all.extend(revs);
        }
        Ok(all)
    })?;
    let mut revs = revs;
    revs.sort_unstable();
    let head = watcher.head().ctx("memory head")?;
    ensure_eq(revs.len(), 40, "every write took a revision")?;
    ensure(
        revs.windows(2).all(|w| w[0] < w[1]) && revs.last() == Some(&head),
        &format!("memory revisions are distinct and end at the head ({head}): {revs:?}"),
    )?;
    // Memory refuses a derivation read; every record is ada's.
    let changes = watcher
        .changes(0, 1000, &reader(&[P_ADA]), None)
        .ctx("memory changes")?;
    let logged: Vec<u64> = changes.iter().map(|c| c.rev).collect();
    ensure_eq(
        logged.clone(),
        (1..=head).collect::<Vec<_>>(),
        "the memory change log is dense",
    )?;
    pass()
}

fn dense_processes(env: &Env<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    let f = env.fresh()?;
    let d = &*f.stores.documents;
    let count = PER_WRITER.to_string();
    let mut children = Vec::new();
    for name in ["a", "b"] {
        children.push(Running::spawn(
            spawn,
            f.dir.path(),
            "documents",
            &[(ENV_ID, name), (ENV_COUNT, &count)],
        )?);
    }
    for child in &mut children {
        child.send("go")?;
    }
    // This handle reads while the processes write: every revision it sees is whole.
    let derivation = ReaderFilter::derivation();
    let mut after = 0;
    let total = PER_WRITER as u64 * 2;
    let started = std::time::Instant::now();
    while after < total {
        for change in d.changes(after, 1000, &derivation, None).ctx("changes")? {
            ensure_eq(
                change.rev,
                after + 1,
                "revisions read while processes write",
            )?;
            after = change.rev;
            ensure(
                d.get_document(&change.target, &derivation)
                    .ctx("get")?
                    .is_some(),
                "a revision without its document",
            )?;
        }
        ensure(
            started.elapsed() < std::time::Duration::from_secs(120),
            &format!("the reading handle stops at revision {after} of {total}"),
        )?;
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let mut seen: BTreeMap<u64, String> = BTreeMap::new();
    for child in children {
        let (ok, lines, stderr) = child.finish()?;
        ensure(ok, &format!("a writer process failed: {stderr}"))?;
        for line in lines.iter().filter_map(|l| l.strip_prefix(WROTE_PREFIX)) {
            let (rev, id) = line
                .trim()
                .split_once(' ')
                .ok_or("a malformed child line")?;
            let rev: u64 = rev.parse().map_err(|e| format!("a bad revision: {e}"))?;
            ensure(
                seen.insert(rev, id.to_owned()).is_none(),
                "two writes took one revision",
            )?;
        }
    }
    ensure_eq(
        seen.keys().copied().collect::<Vec<_>>(),
        (1..=total).collect::<Vec<_>>(),
        "revisions are dense across processes",
    )?;
    pass()
}

fn index_writers(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let other = env.reopen(f.dir.path())?;
    let (Some(index), Some(other_index)) = (f.stores.index.clone(), other.index.clone()) else {
        return skip("this backend has no search index");
    };
    // A document first, so each commit is at the head, never past it.
    let head = f
        .stores
        .documents
        .put_document(
            samples::document("idx/doc", &["space"], "x", "t"),
            Expect::Absent,
        )
        .ctx("put_document")?
        .rev;
    let first = index.writer().ctx("the first writer")?;
    let released = AtomicBool::new(false);
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    std::thread::scope(|scope| -> Result<(), String> {
        let second = scope.spawn(|| {
            let _ = started_tx.send(());
            let result = other_index.writer();
            let after_release = released.load(Ordering::SeqCst);
            (result.map(drop), after_release)
        });
        started_rx
            .recv()
            .map_err(|_| "the second writer never started".to_owned())?;
        std::thread::sleep(std::time::Duration::from_millis(150));
        released.store(true, Ordering::SeqCst);
        let mut first = first;
        first.commit(head).ctx("the first writer's commit")?;
        let (second, after_release) = second
            .join()
            .map_err(|_| "the second writer's thread panicked".to_owned())?;
        match second {
            Ok(()) => ensure(
                after_release,
                "another handle's writer was granted while the first held the index",
            ),
            Err(StoreError::Busy) => Ok(()),
            Err(other) => Err(format!("the second writer failed oddly: {other}")),
        }
    })?;
    let mut next = other_index.writer().ctx("a writer on the other handle")?;
    ensure_eq(
        next.applied().ctx("applied")?,
        head,
        "it reads the first handle's commit",
    )?;
    next.abort();
    pass()
}

/// One call on each store the stores carry, as the async case makes them.
#[cfg(not(target_arch = "wasm32"))]
fn probe(stores: &super::super::Stores) -> Vec<(&'static str, Result<(), StoreError>)> {
    let id = corpus::DOCUMENTS[0].0;
    let mut out: Vec<(&str, Result<(), StoreError>)> = vec![
        (
            "a document read",
            stores.documents.get_document(id, &everyone()).map(drop),
        ),
        (
            "a document write",
            stores
                .documents
                .put_document(
                    samples::document("async/doc", &["space"], "x", "t"),
                    Expect::Any,
                )
                .map(drop),
        ),
        ("a graph read", stores.graph.subgraph(&everyone()).map(drop)),
    ];
    if let Some(index) = &stores.index {
        out.push(("an index read", index.applied().map(drop)));
    }
    if let Some(memory) = &stores.memory {
        out.push(("a memory read", memory.head().map(drop)));
    }
    if let Some(admin) = &stores.admin {
        out.push(("a digest", admin.digest().map(drop)));
    }
    out
}

#[cfg(not(target_arch = "wasm32"))]
fn async_refused(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    corpus::write(&f.stores)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .map_err(|e| format!("a runtime: {e}"))?;
    let refused =
        |e: &StoreError| *e == StoreError::Invalid(crate::blocking::ASYNC_CALL_ERROR.to_owned());
    let stores = f.stores.clone();
    let outcomes = runtime.block_on(async { probe(&stores) });
    for (what, result) in outcomes {
        match result {
            Err(e) if refused(&e) => {}
            other => return Err(format!("{what} from an async task: {other:?}")),
        }
    }
    // Every one of the same calls inside `spawn_blocking` under the guard proceeds.
    let stores = f.stores.clone();
    let guarded = runtime
        .block_on(async move {
            tokio::task::spawn_blocking(move || {
                crate::blocking::in_blocking(|| {
                    probe(&stores)
                        .into_iter()
                        .map(|(what, result)| (what, result.map_err(|e| e.to_string())))
                        .collect::<Vec<_>>()
                })
            })
            .await
        })
        .map_err(|e| format!("joining the blocking task: {e}"))?;
    for (what, result) in guarded {
        ensure(
            result.is_ok(),
            &format!("{what} under the guard in spawn_blocking: {result:?}"),
        )?;
    }
    pass()
}

#[cfg(target_arch = "wasm32")]
fn async_refused(_env: &Env<'_>) -> CaseResult {
    skip("no async runtime on this target")
}
