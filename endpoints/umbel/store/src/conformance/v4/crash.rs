//! Group `crash` (phase 6 section 3.3): a writer child killed (`SIGKILL`) inside a document
//! write, a graph apply, an index commit, a memory write, a forget and an erase. Each child
//! repeats its write, saying `UMBEL-WROTE` after each, and is killed after a few; on reopen
//! nothing is partial, every write it was told of is there, and a forget's or an erase's key
//! destruction is complete or rolled forward by the next writer (D83).

use std::collections::BTreeMap;

use super::super::child::WROTE_PREFIX;
use super::super::{
    CaseResult, Ctx, Env, Stores, ensure, ensure_eq, everyone, pass, reader, samples, skip,
};
use super::{KIND_CRASH, Running, say};
use crate::admin::CheckSeverity;
use crate::memory::{
    AsOf, Erase, EraseOutcome, Forget, ForgetSelector, MemoryChangeKind, ReadFlags, erase_plan,
};
use crate::{DocGraph, Expect, GraphBatch, Node, ReaderFilter, Rev};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    ("a_document_write_killed_leaves_nothing_partial", documents),
    ("a_graph_apply_killed_leaves_nothing_partial", graph),
    ("an_index_commit_killed_leaves_nothing_partial", index),
    ("a_memory_write_killed_leaves_nothing_partial", memory),
    ("a_forget_killed_is_complete_or_rolled_forward", forget),
    ("an_erase_killed_is_complete_or_rolled_forward", erase),
];

/// How many writes each child is told of before it is killed, and how long after the last of
/// them: one child each, so the kill lands at another point of the next write each time.
const KILL_AFTER: [(usize, u64); 3] = [(2, 0), (4, 5), (6, 40)];
/// The most writes a child makes, should no one kill it.
const MAX_WRITES: u64 = 5_000;

/// The suite's crash owner for record `n`: one owner per record, so an erase takes one.
fn owner(n: u64) -> String {
    format!("human:crash-{n}")
}

fn token(n: u64) -> String {
    format!("principal:{}", owner(n))
}

/// The token every crash record also carries, so one reader reads all of them whoever wrote
/// how many.
const CRASH_TOKEN: &str = "group:crash";

/// Each crash record's access: its owner's, and [`CRASH_TOKEN`].
fn access(n: u64) -> [String; 2] {
    [token(n), CRASH_TOKEN.to_owned()]
}

fn doc_id(n: u64) -> String {
    format!("crash/doc-{n:05}")
}

/// The child's loop for `kind`, until it is killed.
pub(crate) fn child(stores: &Stores, kind: &str) -> Result<(), String> {
    let op = kind.strip_prefix(KIND_CRASH).unwrap_or(kind);
    let d = &*stores.documents;
    for n in 0..MAX_WRITES {
        match op {
            "documents" => {
                let meta = d
                    .put_document(
                        samples::document(&doc_id(n), &["space"], &format!("crash {n}"), "t"),
                        Expect::Absent,
                    )
                    .ctx("put_document")?;
                say(&format!("{WROTE_PREFIX} {} {} {n}", meta.rev, doc_id(n)))?;
            }
            "graph" => {
                let meta = d
                    .put_document(
                        samples::document(&doc_id(n), &["space"], &format!("crash {n}"), "t"),
                        Expect::Absent,
                    )
                    .ctx("put_document")?;
                stores
                    .graph
                    .apply(
                        GraphBatch {
                            entries: vec![(doc_id(n), Some(graph_of(n)))],
                        },
                        meta.rev,
                    )
                    .ctx("graph apply")?;
                say(&format!("{WROTE_PREFIX} {} {} {n}", meta.rev, doc_id(n)))?;
            }
            "index" => {
                let index = stores.index.as_ref().ok_or("no search index")?;
                let meta = d
                    .put_document(
                        samples::document(&doc_id(n), &["space"], &format!("crash {n}"), "t"),
                        Expect::Absent,
                    )
                    .ctx("put_document")?;
                let mut writer = index.writer().ctx("writer")?;
                let body = format!("crash body {n} {}", "padding ".repeat(200));
                writer
                    .replace(
                        &doc_id(n),
                        vec![samples::chunk(&doc_id(n), 0, "Crash", &body, &["space"])],
                    )
                    .ctx("replace")?;
                writer.commit(meta.rev).ctx("commit")?;
                say(&format!("{WROTE_PREFIX} {} {} {n}", meta.rev, doc_id(n)))?;
            }
            "memory" | "forget" | "erase" => {
                let memory = stores.memory.as_ref().ok_or("no memory store")?;
                let entry = samples::memory_entry(
                    n,
                    &owner(n),
                    &access(n).each_ref().map(String::as_str),
                    &format!("Crash {n}"),
                    &format!("crash memory number {n}"),
                );
                let receipt = memory
                    .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
                    .ctx("memory write")?;
                let rev = receipt.to_rev.ok_or("a write took no revision")?;
                if op == "forget" {
                    memory
                        .forget(Forget {
                            owner: owner(n),
                            equivalents: Vec::new(),
                            selector: ForgetSelector::Ids(vec![samples::memory_id(n)]),
                            at: samples::MEMORY_AT + 1,
                            trace_id: None,
                        })
                        .ctx("forget")?;
                } else if op == "erase" {
                    let owners = vec![owner(n)];
                    let targets = memory.erase_targets(&owners, None).ctx("erase_targets")?;
                    let outcome = memory
                        .erase(Erase {
                            owners,
                            ids: None,
                            plan: erase_plan(&targets),
                            request: None,
                            at: samples::MEMORY_AT + 1,
                            trace_id: None,
                        })
                        .ctx("erase")?;
                    if !matches!(outcome, EraseOutcome::Erased(_)) {
                        return Err(format!("the erase of {n} did not erase: {outcome:?}"));
                    }
                }
                say(&format!(
                    "{WROTE_PREFIX} {rev} {} {n}",
                    samples::memory_id(n)
                ))?;
            }
            other => return Err(format!("no crash child `{other}`")),
        }
    }
    Ok(())
}

fn graph_of(n: u64) -> DocGraph {
    DocGraph {
        nodes: (0..4)
            .map(|k| Node {
                id: format!("crash:{n}:{k}"),
                kind: "topic".to_owned(),
                label: format!("crash {n} {k}"),
            })
            .collect(),
        edges: Vec::new(),
    }
}

/// A killed child's directory, the stores reopened on it, and what it was told: number to
/// revision.
type Killed = (tempfile::TempDir, Stores, BTreeMap<u64, Rev>);

/// Run a child of `op` on a fresh store, kill it after `after` writes, and answer the reopened
/// stores and what the child was told: number to revision.
fn killed(
    env: &Env<'_>,
    op: &str,
    (after, delay_ms): (usize, u64),
) -> Result<Option<Killed>, String> {
    let Some(spawn) = env.spawn_writer else {
        return Ok(None);
    };
    let f = env.fresh()?;
    let dir = f.dir;
    drop(f.stores);
    let mut child = Running::spawn(spawn, dir.path(), &format!("{KIND_CRASH}{op}"), &[])?;
    child.send("go")?;
    for _ in 0..after {
        child.expect(WROTE_PREFIX)?;
    }
    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
    // Every write it said, those still in the pipe when it died included.
    let (_, lines) = child.kill()?;
    let mut told = BTreeMap::new();
    for line in lines.iter().filter(|l| l.starts_with(WROTE_PREFIX)) {
        let words: Vec<&str> = line.split_whitespace().collect();
        let parsed = (words.get(1), words.get(3));
        let (Some(rev), Some(n)) = (
            parsed.0.and_then(|w| w.parse::<Rev>().ok()),
            parsed.1.and_then(|w| w.parse::<u64>().ok()),
        ) else {
            return Err(format!("a malformed line `{line}`"));
        };
        told.insert(n, rev);
    }
    let stores = env.reopen(dir.path())?;
    settle(&stores)?;
    Ok(Some((dir, stores, told)))
}

/// The document, graph, index and memory heads.
type Heads = (Rev, Rev, Option<Rev>, Option<Rev>);

fn heads(stores: &Stores) -> Result<Heads, String> {
    let documents = stores.documents.head().ctx("head")?;
    let graph = stores.graph.applied().ctx("graph applied")?;
    let index = match &stores.index {
        Some(index) => Some(index.applied().ctx("index applied")?),
        None => None,
    };
    // A memory store nothing has written to yet has no head to answer; that reads as none.
    let memory = match stores.memory.as_ref().map(|memory| memory.head()) {
        None | Some(Err(crate::StoreError::NotProvisioned)) => None,
        Some(head) => Some(head.ctx("memory head")?),
    };
    Ok((documents, graph, index, memory))
}

/// Wait until the heads stop moving. Killing the child reaps only the client; on a client-server
/// backend a `COMMIT` it had already sent can still land on the server a moment later, between
/// two of the checks' reads. The heads are read every 50 ms until three intervals in a row leave
/// them unchanged, bounded at about five seconds. On a loaded machine a commit can land later
/// still, so the read-only checks run through [`settled_checks`].
fn settle(stores: &Stores) -> Result<(), String> {
    let mut last = heads(stores)?;
    let mut still = 0;
    for _ in 0..100 {
        std::thread::sleep(std::time::Duration::from_millis(50));
        let now = heads(stores)?;
        if now == last {
            still += 1;
            if still == 3 {
                return Ok(());
            }
        } else {
            still = 0;
            last = now;
        }
    }
    Err("the heads kept moving for five seconds after the kill".to_owned())
}

/// Run the read-only checks of a reopened store. When the heads moved while they ran, the killed
/// child's last `COMMIT` landed mid-check, so what they saw (or captured, passing) may be torn: the
/// stores settle again and the checks run once more, up to four times. A failure on heads that did
/// not move is the backend's.
fn settled_checks<T>(
    stores: &Stores,
    mut checks: impl FnMut() -> Result<T, String>,
) -> Result<T, String> {
    let mut tries = 1;
    loop {
        let before = heads(stores)?;
        let result = checks();
        let keep = |e: String| match &result {
            Err(failure) => format!("{failure} (and then: {e})"),
            Ok(_) => e,
        };
        let moved = heads(stores).map_err(keep)? != before;
        if !moved || tries == 4 {
            return result;
        }
        tries += 1;
        settle(stores).map_err(keep)?;
    }
}

/// Every document the child began, by number, with the revision it took.
fn documents_written(stores: &Stores) -> Result<BTreeMap<u64, Rev>, String> {
    let d = &*stores.documents;
    let mut out = BTreeMap::new();
    let mut after = 0;
    loop {
        let page = d
            .changes(after, 1000, &ReaderFilter::derivation(), None)
            .ctx("changes")?;
        let Some(last) = page.last().map(|c| c.rev) else {
            return Ok(out);
        };
        ensure(last > after, "a page of changes does not move past `after`")?;
        for change in page {
            if let Some(n) = change
                .target
                .strip_prefix("crash/doc-")
                .and_then(|n| n.parse().ok())
            {
                out.insert(n, change.rev);
            }
        }
        after = last;
    }
}

/// `check` finds no failure, when the backend has an admin.
fn healthy(stores: &Stores, what: &str) -> Result<(), String> {
    if let Some(admin) = &stores.admin {
        let report = admin.check().ctx("check")?;
        let failures: Vec<_> = report
            .findings
            .iter()
            .filter(|f| f.severity == CheckSeverity::Fail)
            .collect();
        ensure(
            failures.is_empty(),
            &format!("{what}: check fails {failures:?}"),
        )?;
    }
    Ok(())
}

/// The change log is dense and every document stands at its change.
fn whole_documents(stores: &Stores, told: &BTreeMap<u64, Rev>) -> Result<Rev, String> {
    let d = &*stores.documents;
    let derivation = ReaderFilter::derivation();
    let head = d.head().ctx("head")?;
    let mut after = 0;
    loop {
        let page = d.changes(after, 1000, &derivation, None).ctx("changes")?;
        if page.is_empty() {
            break;
        }
        for change in page {
            ensure_eq(
                change.rev,
                after + 1,
                "the change log is dense after a kill",
            )?;
            after = change.rev;
            let doc = d
                .get_document(&change.target, &derivation)
                .ctx("get_document")?
                .ok_or_else(|| format!("revision {} lost its document", change.rev))?;
            ensure_eq(doc.rev, change.rev, "a document at its change")?;
        }
    }
    ensure_eq(after, head, "the head is the last change")?;
    for (n, rev) in told {
        let doc = d
            .get_document(&doc_id(*n), &everyone())
            .ctx("get_document")?
            .ok_or_else(|| {
                format!(
                    "`{}`, which the child was told was written, is gone",
                    doc_id(*n)
                )
            })?;
        ensure_eq(doc.rev, *rev, "the revision the child was told")?;
    }
    Ok(head)
}

fn documents(env: &Env<'_>) -> CaseResult {
    for after in KILL_AFTER {
        let Some((_dir, stores, told)) = killed(env, "documents", after)? else {
            return skip("the backend supplied no spawn_writer");
        };
        settled_checks(&stores, || {
            whole_documents(&stores, &told)?;
            healthy(&stores, "after a document write was killed")
        })?;
        // The next writer writes.
        stores
            .documents
            .put_document(
                samples::document("crash/next", &["space"], "next", "t"),
                Expect::Absent,
            )
            .ctx("the next write")?;
    }
    pass()
}

fn graph(env: &Env<'_>) -> CaseResult {
    for after in KILL_AFTER {
        let Some((_dir, stores, told)) = killed(env, "graph", after)? else {
            return skip("the backend supplied no spawn_writer");
        };
        let head = settled_checks(&stores, || {
            let head = whole_documents(&stores, &told)?;
            let applied = stores.graph.applied().ctx("applied")?;
            ensure(applied <= head, "the graph is not past the head")?;
            let nodes = stores.graph.subgraph(&everyone()).ctx("subgraph")?.nodes;
            let mut per_doc: BTreeMap<String, usize> = BTreeMap::new();
            for node in &nodes {
                let n = node.id.split(':').nth(1).unwrap_or_default().to_owned();
                *per_doc.entry(n).or_default() += 1;
            }
            ensure(
                per_doc.values().all(|count| *count == 4),
                &format!("a graph apply left part of its batch: {per_doc:?}"),
            )?;
            // Each document's batch is in the graph exactly when the graph's revision covers it,
            // the one the kill interrupted included.
            for (n, rev) in documents_written(&stores)? {
                ensure_eq(
                    per_doc.get(&n.to_string()).copied().unwrap_or(0),
                    if rev <= applied { 4 } else { 0 },
                    &format!(
                        "a graph apply left part of its batch: document {n} (revision {rev}) against \
                         the graph's revision {applied}"
                    ),
                )?;
            }
            for n in told.keys() {
                ensure_eq(
                    per_doc.get(&n.to_string()).copied(),
                    Some(4),
                    "a graph apply the child was told of",
                )?;
            }
            Ok(head)
        })?;
        // The next apply goes on from where the graph stands.
        stores
            .graph
            .apply(GraphBatch::default(), head)
            .ctx("the next apply")?;
        healthy(&stores, "after a graph apply was killed")?;
    }
    pass()
}

fn index(env: &Env<'_>) -> CaseResult {
    for after in KILL_AFTER {
        let Some((_dir, stores, told)) = killed(env, "index", after)? else {
            return skip("the backend supplied no spawn_writer");
        };
        let Some(index) = stores.index.clone() else {
            return skip("this backend has no search index");
        };
        let (head, applied) = settled_checks(&stores, || {
            let head = whole_documents(&stores, &told)?;
            let applied = index.applied().ctx("applied")?;
            ensure(applied <= head, "the index is not past the head")?;
            for rev in told.values() {
                ensure(*rev <= applied, "a commit the child was told of is applied")?;
            }
            // Before any other writer: each document has its chunk exactly when the index's
            // revision covers it, the commit the kill interrupted included.
            for (n, rev) in documents_written(&stores)? {
                let chunks = index.chunks(&doc_id(n), &everyone()).ctx("chunks")?;
                ensure_eq(
                    chunks.len(),
                    usize::from(rev <= applied),
                    &format!(
                        "document {n} (revision {rev}) against the index's revision {applied}"
                    ),
                )?;
            }
            Ok((head, applied))
        })?;
        // Whatever the kill left, the next writer takes the index and commits.
        let mut writer = index.writer().ctx("the next writer")?;
        ensure_eq(
            writer.applied().ctx("applied")?,
            applied,
            "the next writer's revision",
        )?;
        writer.commit(head).ctx("the next commit")?;
        healthy(&stores, "after an index commit was killed")?;
    }
    pass()
}

/// The ids the memory change log says were created, read page by page to its head.
fn memory_created(
    memory: &std::sync::Arc<dyn crate::memory::MemoryStore>,
    crash: &ReaderFilter,
) -> Result<std::collections::BTreeSet<String>, String> {
    let mut created = std::collections::BTreeSet::new();
    let mut after = 0;
    loop {
        let page = memory
            .changes(after, 1000, crash, None)
            .ctx("memory changes on reopen")?;
        let Some(last) = page.last().map(|c| c.rev) else {
            break;
        };
        ensure(
            last > after,
            "a page of memory changes does not move past `after`",
        )?;
        for change in page {
            if change.kind == MemoryChangeKind::Created {
                created.insert(change.id);
            }
        }
        after = last;
    }
    Ok(created)
}

/// Every memory record the child may have written reads whole or not at all; those it was told
/// of read (a write) or not (a forget, an erase); the next writer leaves nothing unsettled.
fn memory_after(env: &Env<'_>, op: &str) -> CaseResult {
    for after in KILL_AFTER {
        let Some((_dir, stores, told)) = killed(env, op, after)? else {
            return skip("the backend supplied no spawn_writer");
        };
        let Some(memory) = stores.memory.clone() else {
            return skip("the backend's stores carry no memory store");
        };
        let at = samples::MEMORY_AT + 2;
        let crash = reader(&[CRASH_TOKEN]);
        // On reopen, before any writer recovers anything: a record that reads is one the log
        // says was created. The killed child's last `COMMIT` may still land on a server backend
        // after the kill, so the log is read again after the probes: a creation is append-only and
        // commits with its record, so the later read sees every record the probes saw.
        let created = memory_created(&memory, &crash)?;
        let probe_to = (told.len() as u64 + 2)
            .max(created.len() as u64 + 2)
            .min(MAX_WRITES);
        let mut found_ids = Vec::new();
        for n in 0..=probe_to {
            let id = samples::memory_id(n);
            let found = memory
                .get(&id, AsOf::at(at), ReadFlags::at(at), &crash)
                .ok()
                .flatten();
            if let Some(record) = found {
                found_ids.push((n, id));
                ensure_eq(
                    record.text.as_str(),
                    format!("crash memory number {n}").as_str(),
                    &format!("record {n} reads whole on reopen"),
                )?;
            }
        }
        let created_after = memory_created(&memory, &crash)?;
        for (n, id) in &found_ids {
            ensure(
                created_after.contains(id),
                &format!("record {n} reads on reopen, and the log has no creation for it"),
            )?;
        }
        // The next writer rolls forward whatever was left.
        memory
            .write(samples::memory_batch(
                samples::MEMORY_AT,
                vec![samples::memory_entry(
                    MAX_WRITES + 1,
                    &owner(MAX_WRITES + 1),
                    &access(MAX_WRITES + 1).each_ref().map(String::as_str),
                    "Next",
                    "the next writer",
                )],
            ))
            .ctx("the next write")?;
        // The whole change log, page by page to the head, through the one token every record
        // carries: dense, and naming every record the child began.
        let head = memory.head().ctx("memory head")?;
        let mut logged = Vec::new();
        let mut kinds: BTreeMap<String, Vec<MemoryChangeKind>> = BTreeMap::new();
        loop {
            let after = logged.last().copied().unwrap_or(0);
            let page = memory
                .changes(after, 1000, &crash, None)
                .ctx("memory changes")?;
            if page.is_empty() {
                break;
            }
            ensure(
                page.iter().all(|c| c.rev > after),
                "a page of memory changes does not move past `after`",
            )?;
            for change in page {
                logged.push(change.rev);
                kinds.entry(change.id).or_default().push(change.kind);
            }
        }
        ensure_eq(
            logged,
            (1..=head).collect::<Vec<_>>(),
            "the memory change log is dense",
        )?;
        // A record the log says was created reads whole, unless the log also says it was erased
        // or purged, and then it does not read at all.
        // The child writes its records in order, so none past the last the log names, or the
        // last it was told of, can exist; each up to two past them is read directly, the log
        // naming it or not.
        let logged_last = (0..=MAX_WRITES)
            .filter(|n| kinds.contains_key(&samples::memory_id(*n)))
            .max()
            .unwrap_or(0);
        let probe_to = logged_last
            .max(told.keys().copied().max().unwrap_or(0))
            .saturating_add(2)
            .min(MAX_WRITES);
        for n in 0..=probe_to {
            let id = samples::memory_id(n);
            let Some(changes) = kinds.get(&id) else {
                ensure(
                    !told.contains_key(&n),
                    &format!("record {n}, which the child was told of, has no change"),
                )?;
                let unlogged = memory
                    .get(&id, AsOf::at(at), ReadFlags::at(at), &crash)
                    .map_err(|e| format!("memory record {n} after the kill: {e}"))?;
                ensure(
                    unlogged.is_none(),
                    &format!("record {n} reads, and the log has no change for it"),
                )?;
                continue;
            };
            let gone = changes
                .iter()
                .any(|k| matches!(k, MemoryChangeKind::Erased | MemoryChangeKind::Purged));
            let record = memory
                .get(&id, AsOf::at(at), ReadFlags::at(at), &crash)
                .map_err(|e| format!("memory record {n} after the kill: {e}"))?;
            match &record {
                Some(record) => ensure_eq(
                    record.text.as_str(),
                    format!("crash memory number {n}").as_str(),
                    "a record reads whole",
                )?,
                None => ensure(gone, &format!("record {n} was created and does not read"))?,
            }
            ensure(
                !(gone && record.is_some()),
                &format!("record {n} was erased and still reads"),
            )?;
            if told.contains_key(&n) {
                ensure_eq(
                    record.is_some(),
                    op == "memory",
                    &format!("record {n}, which the child was told of"),
                )?;
            }
        }
        // And the other way: every crash record that reads is one the log says is live.
        let listed = super::super::memory::list_ids(
            &*memory,
            &super::super::memory::list_query(at),
            &crash,
        )?;
        for id in listed
            .iter()
            .filter(|id| **id != samples::memory_id(MAX_WRITES + 1))
        {
            let live = kinds.get(id).is_some_and(|changes| {
                changes.contains(&MemoryChangeKind::Created)
                    && !changes
                        .iter()
                        .any(|k| matches!(k, MemoryChangeKind::Erased | MemoryChangeKind::Purged))
            });
            ensure(
                live,
                &format!("record `{id}` reads, and the log has it not live"),
            )?;
        }
        let keys = memory.key_status().ctx("key_status")?;
        ensure_eq(
            keys.unsettled,
            0,
            "nothing is left unsettled by the next writer",
        )?;
        healthy(&stores, &format!("after a {op} was killed"))?;
    }
    pass()
}

fn memory(env: &Env<'_>) -> CaseResult {
    memory_after(env, "memory")
}

fn forget(env: &Env<'_>) -> CaseResult {
    memory_after(env, "forget")
}

fn erase(env: &Env<'_>) -> CaseResult {
    memory_after(env, "erase")
}
