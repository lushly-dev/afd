//! Group `archive` (phase 6 section 3.3): `export` then `import` into a fresh store gives equal
//! archive and content digests and byte-identical reads for three readers; `export` under
//! concurrent writes gives one snapshot's items; import refuses a non-empty space, a stream that
//! fails part-way, an item named twice, items out of canonical order (D253), a malformed item and
//! a memory confirmation whose assurance the memory store would refuse, writing nothing. The archive files'
//! own checks (each file's `sha256`, the manifest's digests) are `store-restore`'s (section 6.2),
//! over these items.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};

use super::super::{
    CaseResult, Ctx, Env, Fresh, SPACE, Stores, ensure, ensure_eq, everyone, pass, samples, skip,
};
use super::corpus::{self, Reads};
use crate::archive::ArchiveItem;
use crate::{Expect, ListQuery, StoreError};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    (
        "an_imported_export_reads_alike_for_three_readers",
        round_trip,
    ),
    (
        "an_export_under_concurrent_writes_is_one_snapshot",
        snapshot,
    ),
    ("import_refuses_a_space_that_is_not_empty", non_empty),
    ("import_refuses_a_stream_that_fails_part_way", failed_stream),
    ("import_refuses_an_item_named_twice_or_malformed", bad_items),
];

/// Every item `stores`' admin exports.
pub(crate) fn export(stores: &Stores) -> Result<Vec<ArchiveItem>, String> {
    let admin = stores.admin.as_ref().ok_or("the stores carry no admin")?;
    let mut items = Vec::new();
    admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .ctx("export")?;
    Ok(items)
}

/// Import `items` into the fresh store `into`.
pub(crate) fn import(into: &Stores, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
    let admin = into
        .admin
        .as_ref()
        .ok_or_else(|| StoreError::invalid("the stores carry no admin"))?;
    let mut stream = items.into_iter().map(Ok);
    admin.import(&mut stream)
}

/// Whether a store is as empty as a fresh one: no document, no change, no memory.
fn empty(stores: &Stores) -> Result<bool, String> {
    let d = &*stores.documents;
    let docs = d
        .list_documents(&ListQuery::all(10), &crate::ReaderFilter::derivation())
        .ctx("list_documents")?;
    let memory_empty = match &stores.memory {
        Some(memory) => match memory.head() {
            Ok(head) => head == 0,
            Err(StoreError::NotProvisioned) => true,
            Err(other) => return Err(format!("memory head: {other}")),
        },
        None => true,
    };
    Ok(docs.items.is_empty() && d.head().ctx("head")? == 0 && memory_empty)
}

fn needs(env: &Env<'_>) -> Result<Option<Fresh>, String> {
    let f = env.fresh()?;
    if f.stores.admin.is_none() {
        return Ok(None);
    }
    Ok(Some(f))
}

fn round_trip(env: &Env<'_>) -> CaseResult {
    let Some(source) = needs(env)? else {
        return skip("the backend's stores carry no admin");
    };
    let Some(carry_keys) = source.stores.hooks.carry_keys else {
        return skip("the backend supplied no carry_keys hook");
    };
    corpus::write(&source.stores)?;
    // An overwrite and a delete, so the change log holds more than the current documents.
    let d = &*source.stores.documents;
    d.put_document(
        samples::document(corpus::DOCUMENTS[0].0, &["space"], "rewritten", "t"),
        Expect::Any,
    )
    .ctx("overwrite")?;
    let reads = Reads {
        index: false,
        memory: true,
    };
    let before = corpus::views(&source.stores, reads)?;
    let source_admin = source.stores.admin.clone().ok_or("no admin")?;
    let digests = source_admin.digest().ctx("the source's digest")?;
    let items = export(&source.stores)?;
    let target = env.fresh()?;
    let source_dir = source.dir.path().to_owned();
    let target_dir = target.dir.path().to_owned();
    let Fresh {
        dir: target_guard,
        stores,
    } = target;
    drop(stores);
    let Fresh {
        dir: source_guard,
        stores,
    } = source;
    drop((stores, source_admin));
    // The keys go first: an import refuses live memory whose keys it cannot find (6.2, D251).
    carry_keys(&source_dir, &target_dir, SPACE).map_err(|e| format!("carrying keys: {e}"))?;
    let keyed = env.reopen(&target_dir)?;
    import(&keyed, items).ctx("import")?;
    drop(keyed);
    let imported = env.reopen(&target_dir)?;
    let admin = imported
        .admin
        .clone()
        .ok_or("the imported stores carry no admin")?;
    ensure_eq(
        admin.digest().ctx("the copy's digest")?,
        digests,
        "the digests",
    )?;
    let after = corpus::views(&imported, reads)?;
    for (n, (was, now)) in before.iter().zip(&after).enumerate() {
        ensure_eq(now, was, &format!("reader {n}'s reads of the copy"))?;
    }
    drop((source_guard, target_guard));
    pass()
}

/// What an export holds: its change revisions (sorted), the documents its puts wrote, its
/// documents, and its documents' highest revision.
fn shape(items: &[ArchiveItem]) -> (Vec<u64>, BTreeSet<String>, BTreeSet<String>, u64) {
    let mut revs = Vec::new();
    let mut puts = BTreeSet::new();
    let mut docs = BTreeSet::new();
    let mut highest = 0;
    for item in items {
        match item {
            ArchiveItem::Change {
                rev,
                change,
                target,
                ..
            } => {
                revs.push(*rev);
                if change == "put" {
                    puts.insert(target.clone());
                }
            }
            ArchiveItem::Document { id, rev, .. } => {
                docs.insert(id.clone());
                highest = highest.max(*rev);
            }
            _ => {}
        }
    }
    revs.sort_unstable();
    (revs, puts, docs, highest)
}

/// One snapshot's items: changes dense from 1 to its head, and exactly the documents they wrote.
fn one_snapshot(items: &[ArchiveItem], head: u64, what: &str) -> Result<(), String> {
    let (revs, puts, docs, highest) = shape(items);
    ensure_eq(
        revs,
        (1..=head).collect::<Vec<_>>(),
        &format!("{what}: its changes"),
    )?;
    ensure(
        highest <= head,
        &format!("{what}: no document past its changes"),
    )?;
    ensure_eq(
        docs,
        puts,
        &format!("{what}: exactly the documents its changes wrote"),
    )
}

fn snapshot(env: &Env<'_>) -> CaseResult {
    let Some(f) = needs(env)? else {
        return skip("the backend's stores carry no admin");
    };
    let corpus_head = corpus::write(&f.stores)?;
    let admin = f.stores.admin.clone().ok_or("no admin")?;
    let writer = env.reopen(f.dir.path())?;
    let put = |n: usize| -> Result<(), String> {
        let id = format!("busy/doc-{n:04}");
        writer
            .documents
            .put_document(samples::document(&id, &["space"], &id, "t"), Expect::Absent)
            .ctx("a write")
            .map(drop)
    };
    // A snapshot taken, then written past on another handle: it still exports what it saw.
    let snap = admin.snapshot().ctx("snapshot")?;
    ensure_eq(snap.heads().documents, corpus_head, "the snapshot's head")?;
    for n in 0..5 {
        put(n)?;
    }
    let mut old = Vec::new();
    snap.export(&mut |item| {
        old.push(item);
        Ok(())
    })
    .ctx("the old snapshot's export")?;
    one_snapshot(&old, corpus_head, "a snapshot written past")?;
    ensure(
        shape(&old).2.iter().all(|id| !id.starts_with("busy/")),
        "a snapshot holds nothing written after it",
    )?;
    ensure_eq(
        shape(&export(&f.stores)?).2.len(),
        corpus::DOCUMENTS.len() + 5,
        "a later export holds the writes",
    )?;
    // Exports while another handle writes: each is one snapshot, and they see it write.
    let written = std::sync::atomic::AtomicUsize::new(5);
    let stop = AtomicBool::new(false);
    let heads = std::thread::scope(|scope| -> Result<Vec<u64>, String> {
        let writes = scope.spawn(|| -> Result<(), String> {
            while !stop.load(Ordering::SeqCst) {
                let n = written.load(Ordering::SeqCst);
                put(n)?;
                written.store(n + 1, Ordering::SeqCst);
            }
            Ok(())
        });
        // The exports, their result kept so the writer is stopped and joined whatever it is.
        let exports = || -> Result<Vec<u64>, String> {
            let mut heads = Vec::new();
            let mut last = corpus_head + 5;
            for _ in 0..3 {
                // Wait until a write past the last export's head has committed.
                let started = std::time::Instant::now();
                while f.stores.documents.head().ctx("head")? <= last {
                    if writes.is_finished() || started.elapsed().as_secs() > 60 {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                let items = export(&f.stores)?;
                let head = shape(&items).0.len() as u64;
                one_snapshot(&items, head, "an export under writes")?;
                heads.push(head);
                last = head;
            }
            Ok(heads)
        };
        // Stops the writer on every way out, a panic's unwinding included.
        struct Stop<'a>(&'a AtomicBool);
        impl Drop for Stop<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let guard = Stop(&stop);
        let heads = exports();
        drop(guard);
        let wrote = writes
            .join()
            .map_err(|_| "the writer thread panicked".to_owned());
        let heads = heads?;
        wrote??;
        Ok(heads)
    })?;
    ensure(
        heads.windows(2).all(|w| w[0] < w[1]) && heads[0] > corpus_head + 5,
        &format!("each export saw the writes before it began: {heads:?}"),
    )?;
    pass()
}

fn non_empty(env: &Env<'_>) -> CaseResult {
    let Some(source) = needs(env)? else {
        return skip("the backend's stores carry no admin");
    };
    corpus::write(&source.stores)?;
    let items = export(&source.stores)?;
    let target = env.fresh()?;
    target
        .stores
        .documents
        .put_document(
            samples::document("other/doc", &["space"], "already here", "t"),
            Expect::Absent,
        )
        .ctx("put_document")?;
    let admin = target.stores.admin.clone().ok_or("no admin")?;
    let before = admin.digest().ctx("digest")?;
    super::super::expect_err(
        import(&target.stores, items),
        "an import into a space that is not empty",
        |e| matches!(e, StoreError::Conflict { .. }),
    )?;
    ensure_eq(
        admin.digest().ctx("digest")?,
        before,
        "the target is unchanged",
    )?;
    ensure_eq(
        target.stores.documents.head().ctx("head")?,
        1,
        "the target's head",
    )?;
    pass()
}

fn failed_stream(env: &Env<'_>) -> CaseResult {
    let Some(source) = needs(env)? else {
        return skip("the backend's stores carry no admin");
    };
    corpus::write(&source.stores)?;
    let items = export(&source.stores)?;
    ensure(items.len() > 4, "the corpus exports items")?;
    let carry_keys = source.stores.hooks.carry_keys;
    let Fresh {
        dir: source_guard,
        stores,
    } = source;
    drop(stores);
    for cut in [1, items.len() / 2, items.len() - 1] {
        let target = env.fresh()?;
        let admin = target.stores.admin.clone().ok_or("no admin")?;
        let mut stream = items
            .iter()
            .take(cut)
            .cloned()
            .map(Ok)
            .chain(std::iter::once(Err(StoreError::Io(
                "the archive ended early".to_owned(),
            ))));
        ensure(
            admin.import(&mut stream).is_err(),
            &format!("an import of a stream failing after {cut} items succeeded"),
        )?;
        drop(admin);
        ensure(
            empty(&target.stores)?,
            &format!("a stream failing after {cut} items left something written"),
        )?;
        // Nothing was written, so the whole archive imports after, once the keys its live
        // memory needs are in place (D251).
        let Fresh { dir, stores } = target;
        drop(stores);
        if let Some(carry) = carry_keys {
            carry(source_guard.path(), dir.path(), SPACE)
                .map_err(|e| format!("carrying keys: {e}"))?;
        }
        let keyed = env.reopen(dir.path())?;
        import(&keyed, items.clone()).ctx("the import after")?;
    }
    pass()
}

fn bad_items(env: &Env<'_>) -> CaseResult {
    let Some(source) = needs(env)? else {
        return skip("the backend's stores carry no admin");
    };
    corpus::write(&source.stores)?;
    let items = export(&source.stores)?;
    let first_document = items
        .iter()
        .find(|item| matches!(item, ArchiveItem::Document { .. }))
        .cloned()
        .ok_or("the export holds no document")?;
    // The repeat right after the first, so it is refused as a repeat, not as out of order.
    let mut twice = items.clone();
    let at = twice
        .iter()
        .position(|item| item == &first_document)
        .ok_or("the export holds its first document")?;
    twice.insert(at + 1, first_document.clone());
    // Every item, in reverse canonical order (D253, #4808 review row 24).
    let mut reversed = items.clone();
    reversed.reverse();
    let mut malformed = items.clone();
    if let Some(ArchiveItem::Document { bytes, .. }) = malformed
        .iter_mut()
        .find(|item| matches!(item, ArchiveItem::Document { .. }))
    {
        "!!! not base64url !!!".clone_into(bytes);
    }
    // A memory version's confirmation whose assurance the memory store would refuse: a
    // `declared` one without its evidence (#3855).
    let mut unproven = items.clone();
    let confirmed = unproven.iter_mut().find_map(|item| match item {
        ArchiveItem::Memory {
            state: crate::archive::MemoryArchiveState::Live,
            metadata,
            ..
        } => metadata.get_mut("envelope"),
        _ => None,
    });
    let has_memory = confirmed.is_some();
    if source.stores.memory.is_some() && !has_memory {
        return Err("the export of the corpus holds no live memory item".into());
    }
    if let Some(envelope) = confirmed {
        // Version 4, where a `declared` assurance is valid only with its evidence.
        envelope["version"] = serde_json::json!(4);
        envelope["confirmation"] = serde_json::json!({
            "by": "human:ada",
            "at": "2026-12-02T08:00:00Z",
            "priorAuthority": "agent",
            "assurance": {
                "level": "declared",
                "method": "person-page",
                "namespace": "work",
                "authTime": "2026-12-02T08:00:00Z",
                "acr": "c1",
            },
        });
    }
    let mut cases = vec![
        ("an item named twice", twice),
        ("items out of canonical order", reversed),
        ("a malformed item", malformed),
    ];
    if has_memory {
        cases.push(("a memory confirmation without its evidence", unproven));
    }
    for (what, bad) in cases {
        let target = env.fresh()?;
        let refused = import(&target.stores, bad);
        ensure(refused.is_err(), &format!("an import of {what} succeeded"))?;
        let words = match what {
            "an item named twice" => Some("item twice"),
            "items out of canonical order" => Some("not in canonical ascending order"),
            _ => None,
        };
        if let (Err(err), Some(words)) = (&refused, words) {
            ensure(
                matches!(err, StoreError::Invalid(_)) && err.to_string().contains(words),
                &format!("an import of {what} was refused for another reason: {err}"),
            )?;
        }
        if let Err(err) = refused
            && what.starts_with("a memory")
        {
            ensure(
                matches!(err, StoreError::Invalid(_))
                    && err.to_string().contains("archived memory"),
                &format!("an import of {what} was refused for another reason: {err}"),
            )?;
        }
        ensure(
            empty(&target.stores)?,
            &format!("an import of {what} left something written"),
        )?;
        ensure(
            target
                .stores
                .documents
                .list_documents(&ListQuery::all(10), &everyone())
                .ctx("list")?
                .items
                .is_empty(),
            "nothing listed",
        )?;
    }
    pass()
}
