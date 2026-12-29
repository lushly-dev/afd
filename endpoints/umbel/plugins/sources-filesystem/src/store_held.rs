//! Store-held collections (phase 6 section 5.8, D146): a collection whose `source` is `store` has
//! the document store as its source. `sources-sync` refuses one; `sources-import` reads its folder
//! into documents and `sources-export` writes its documents to its folder, both at the operator's
//! command line, the only caller the host lets reach such a folder.
//!
//! The folder's sidecar, `.umbel-export.json` at the collection's root, records for each file the
//! document's id, revision and content hash when the two last agreed, by an import or an export.
//! An import refuses to overwrite a document whose revision has moved since then, unless `force`
//! names its path; the person decides.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError, Outcome, failure, success};
use umbel_store::{ContentHash, Expect, ListQuery};

use crate::sync::{Budget, Import, collections_of, schema, sync_collection};
use crate::{access, fail};

/// The sidecar's file name, at the collection's root. Never read as a document.
pub(crate) const SIDECAR: &str = ".umbel-export.json";
/// The sidecar's format version.
const SIDECAR_VERSION: u64 = 1;
/// The default for an import's `limit`.
const DEFAULT_LIMIT: usize = 5000;
/// Documents listed per page by an export.
const PAGE: u32 = 500;
/// The most bytes of files the host lets one call read (its `content_read` budget).
const CALL_READ_BYTES: u64 = 64 * 1024 * 1024;
/// The host's bound on the sidecar (`EXPORT_SIDECAR_MAX_BYTES`).
const SIDECAR_MAX_BYTES: u64 = 32 * 1024 * 1024;

/// The id listed before `id` in `items`: where a call that stops at `id` ends.
fn previous_id(items: &[umbel_store::DocMeta], id: &str) -> Option<String> {
    let at = items.iter().position(|item| item.id == id)?;
    at.checked_sub(1).map(|before| items[before].id.clone())
}

/// `sources-sync` on a store-held collection (`SOURCES_STORE_HELD`, section 7.4).
pub(crate) fn refused(space: &str, collection: &str) -> Outcome {
    failure(
        "SOURCES_STORE_HELD",
        &format!(
            "the collection `{collection}` of `{space}` is store-held: its documents are the source, and its folder is not synced"
        ),
        "Call sources-import at the operator's command line to read the folder into the store, or sources-export to write the store to it.",
    )
    .with_error_details(json!({ "command": "sources-import" }))
}

/// One sidecar entry: the document a file agreed with.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Recorded {
    id: String,
    rev: u64,
    hash: String,
}

/// The sidecar's entries by path: empty when the folder has none.
fn read_sidecar(
    cx: &Cx,
    space: &str,
    collection: &str,
) -> Result<BTreeMap<String, Recorded>, Outcome> {
    match sidecar_of(cx, space, collection).map(|(read, _)| read) {
        Ok(Ok(entries)) => Ok(entries),
        Ok(Err(why)) => Err(failure(
            "SOURCES_SIDECAR_INVALID",
            &format!("the folder's {SIDECAR} does not read: {why}"),
            "Run sources-export to write the folder and its sidecar again, or remove the sidecar to import every file as changed.",
        )),
        Err(error) => Err(fail::host(&error)),
    }
}

/// The sidecar's entries, or why it does not read; a host error apart.
/// With what the read may have cost of the call's budget: the host counts a file's size when it
/// looks, which can differ from the bytes it then reads, so the sidecar's bound when there is one.
#[allow(clippy::type_complexity)]
fn sidecar_of(
    cx: &Cx,
    space: &str,
    collection: &str,
) -> Result<(Result<BTreeMap<String, Recorded>, String>, u64), HostError> {
    let bytes = match cx.content_read(space, collection, SIDECAR) {
        Ok(bytes) => bytes,
        Err(HostError::NotFound(_)) => return Ok((Ok(BTreeMap::new()), 0)),
        Err(error) => return Err(error),
    };
    Ok((parse_sidecar(&bytes, space, collection), SIDECAR_MAX_BYTES))
}

fn parse_sidecar(
    bytes: &[u8],
    space: &str,
    collection: &str,
) -> Result<BTreeMap<String, Recorded>, String> {
    let invalid = |why: &str| why.to_owned();
    let value: Value = serde_json::from_slice(bytes).map_err(|e| invalid(&e.to_string()))?;
    if value.get("version").and_then(Value::as_u64) != Some(SIDECAR_VERSION) {
        return Err(invalid("its version is not 1"));
    }
    if value.get("space").and_then(Value::as_str) != Some(space)
        || value.get("collection").and_then(Value::as_str) != Some(collection)
    {
        return Err(invalid("it names another space or collection"));
    }
    let mut out = BTreeMap::new();
    for (path, entry) in value
        .get("documents")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("it has no documents object"))?
    {
        let (Some(id), Some(rev), Some(hash)) = (
            entry.get("id").and_then(Value::as_str),
            entry.get("rev").and_then(Value::as_u64),
            entry.get("contentHash").and_then(Value::as_str),
        ) else {
            return Err(invalid(&format!("the entry for `{path}` is incomplete")));
        };
        out.insert(
            path.clone(),
            Recorded {
                id: id.to_owned(),
                rev,
                hash: hash.to_owned(),
            },
        );
    }
    Ok(out)
}

/// Write the sidecar, whole, replacing what was there.
fn write_sidecar(
    cx: &Cx,
    space: &str,
    collection: &str,
    entries: &BTreeMap<String, Recorded>,
) -> Result<(), Outcome> {
    let documents: serde_json::Map<String, Value> = entries
        .iter()
        .map(|(path, entry)| {
            (
                path.clone(),
                json!({ "id": entry.id, "rev": entry.rev, "contentHash": entry.hash }),
            )
        })
        .collect();
    let body = json!({
        "version": SIDECAR_VERSION,
        "space": space,
        "collection": collection,
        "documents": documents,
    });
    let mut bytes = serde_json::to_vec_pretty(&body).unwrap_or_default();
    bytes.push(b'\n');
    cx.content_replace(space, collection, SIDECAR, &bytes, Expect::Any)
        .map(|_| ())
        .map_err(|error| fail::host(&error))
}

/// The call's space, and the one store-held collection `input` names.
fn target(input: &Value, cx: &Cx) -> Result<(String, crate::collection::Collection), Outcome> {
    let Some(space) = cx.call().space.clone() else {
        return Err(failure(
            "SPACE_NOT_FOUND",
            "the call resolved no space",
            "Pass `space`, or set default_space in umbel.toml.",
        ));
    };
    let Some(name) = input.get("collection").and_then(Value::as_str) else {
        return Err(failure(
            "SOURCE_INVALID",
            "`collection` is required",
            "Name the store-held collection to import or export.",
        ));
    };
    let mut chosen = collections_of(cx, &space, Some(name), true)?;
    let collection = chosen.remove(0);
    Ok((space, collection))
}

/// `sources-import`: read the folder into the store (section 5.8).
pub(crate) fn import(input: &Value, cx: &mut Cx) -> Outcome {
    let cx: &Cx = cx;
    let (space, collection) = match target(input, cx) {
        Ok(found) => found,
        Err(outcome) => return outcome,
    };
    let id = collection.info.id.clone();
    let dry_run = input
        .get("dry_run")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let limit = input
        .get("limit")
        .and_then(Value::as_u64)
        .map_or(DEFAULT_LIMIT, |limit| {
            usize::try_from(limit).unwrap_or(DEFAULT_LIMIT)
        });
    let force = forced(input);
    let mut sidecar = match read_sidecar(cx, &space, &id) {
        Ok(sidecar) => sidecar,
        Err(outcome) => return outcome,
    };
    let schema = match schema(cx) {
        Ok(schema) => schema,
        Err(outcome) => return outcome,
    };
    let all_ids: Vec<String> = match cx.content_collections(&space) {
        Ok(declared) => declared.into_iter().map(|info| info.id).collect(),
        Err(error) => return fail::host(&error),
    };
    let rules = Import {
        recorded: sidecar
            .iter()
            .map(|(path, entry)| (path.clone(), entry.rev))
            .collect(),
        force,
        after: input
            .get("after")
            .and_then(Value::as_str)
            .map(str::to_owned),
    };
    let mut budget = Budget {
        bytes: 0,
        files: limit,
        readable_bytes: 0,
    };
    let report = match sync_collection(
        cx,
        &space,
        &collection,
        &schema,
        &all_ids,
        dry_run,
        None,
        &mut budget,
        Some(&rules),
    ) {
        Ok(report) => report,
        Err(error) => return fail::host(&error),
    };
    if !dry_run {
        for (path, (doc, rev, hash)) in &report.recorded {
            sidecar.insert(
                path.clone(),
                Recorded {
                    id: doc.clone(),
                    rev: *rev,
                    hash: hash.clone(),
                },
            );
        }
        if let Err(outcome) = write_sidecar(cx, &space, &id, &sidecar) {
            return outcome;
        }
    }
    let skipped = report.skips.reasons().clone();
    let mut outcome = success(json!({
        "space": space,
        "collection": id,
        "dry_run": dry_run,
        "added": report.added,
        "updated": report.updated,
        "unchanged": report.unchanged,
        "refused": report.refused,
        "skipped": skipped,
        "remaining": report.remaining,
        "stoppedAfter": report.stopped_after,
        "limited": report.limited,
    }));
    if !report.refused.is_empty() {
        outcome = outcome.with_warning_details(
            "SOURCES_IMPORT_CHANGED",
            &format!(
                "{} file(s) were not imported: their documents changed in the store since the folder's last import or export",
                report.refused.len()
            ),
            json!({
                "paths": report.refused,
                "suggestion": "Run sources-export to bring the store's version into the folder, or import again with force naming each path whose file should win.",
            }),
        );
    }
    if report.remaining {
        outcome = outcome.with_warning(
            "SOURCES_REMAINING",
            "the import stopped at its limit; run it again with `after` set to `stoppedAfter` to read the rest",
        );
    }
    outcome
}

/// Paths an export never writes: names the sync reads as rules or as the sidecar, and names the
/// container format reserves. A document at one is reported, not written.
fn reserved(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    path == SIDECAR || matches!(name, access::FILE_NAME | "index.md" | "log.md")
}

/// The paths `input` names in `force`.
fn forced(input: &Value) -> BTreeSet<String> {
    input
        .get("force")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

/// `sources-export`: write the collection's documents to its folder, then the sidecar (section
/// 5.8). The folder is the collection's root (the amendments from step 10). A file edited since
/// the folder last agreed with the store is not overwritten unless `force` names it, and a file
/// whose document is gone stays, its sidecar entry kept so an import does not bring it back
/// unasked. The files it reads stay within the host's per-call bytes: a larger export stops with
/// `remaining` and the document id it stopped after, saving what it did, and the next call passes
/// it as `after`.
#[allow(clippy::too_many_lines)]
pub(crate) fn export(input: &Value, cx: &mut Cx) -> Outcome {
    let cx: &Cx = cx;
    let (space, collection) = match target(input, cx) {
        Ok(found) => found,
        Err(outcome) => return outcome,
    };
    let id = collection.info.id.clone();
    let force = forced(input);
    // A sidecar that does not read records nothing: the export writes a new one, and says so,
    // since any entry it held for a deleted document is lost with it.
    let (before, replaced, mut read) = match sidecar_of(cx, &space, &id) {
        Ok((Ok(entries), size)) => (entries, None, size),
        Ok((Err(why), size)) => (BTreeMap::new(), Some(why), size),
        Err(error) => return fail::host(&error),
    };
    // The folder's files and their sizes, listed without reading them.
    let on_folder: BTreeMap<String, u64> = match crate::collection::list(cx, &space, &id) {
        Ok(Some(entries)) => entries.into_iter().map(|e| (e.path, e.size)).collect(),
        Ok(None) => {
            return failure(
                "SOURCE_LIMIT",
                "the collection's folder holds too many files to export into",
                "Move files out of the collection's root, or split the collection.",
            );
        }
        Err(error) => return fail::host(&error),
    };
    // Entries are kept until this export replaces them, so a call that stops early loses none.
    let mut sidecar = before.clone();
    let mut refused: Vec<String> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut exported = 0usize;
    let mut processed = 0usize;
    // Files this call wrote: in the folder now, whatever the listing said.
    let mut written: BTreeSet<String> = BTreeSet::new();
    let mut after: Option<String> = input
        .get("after")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut stopped_after: Option<String> = None;
    'pages: loop {
        let query = ListQuery {
            collection: Some(id.clone()),
            prefix: None,
            doc_type: None,
            after: after.clone(),
            limit: PAGE,
        };
        let page = match cx.doc_list(&space, &query) {
            Ok(page) => page,
            Err(error) => return fail::host(&error),
        };
        for meta in &page.items {
            // Start with the listing. Only a write needs bytes. If the document moved,
            // repeat the folder checks at its current path before replacing anything.
            let mut opened: Option<umbel_store::Document> = None;
            let mut disk = None;
            loop {
                let (path, rev, hash) = match &opened {
                    Some(doc) => (doc.write.path.clone(), doc.rev, &doc.write.content_hash),
                    None => (meta.path.clone(), meta.rev, &meta.content_hash),
                };
                let unwritable = |skipped: &mut Vec<Value>, path: String| {
                    skipped.push(json!({ "path": path, "code": "SOURCES_PATH_UNWRITABLE" }));
                };
                if reserved(&path) {
                    skipped.push(json!({ "path": path, "code": "SOURCES_PATH_RESERVED" }));
                    break;
                }
                if (opened.is_none() || path != meta.path) && on_folder.contains_key(&path) {
                    // Charge each read at the cap, since a file may grow after listing.
                    let room = collection.info.max_file_bytes;
                    if processed > 0 && read + room > CALL_READ_BYTES {
                        stopped_after =
                            previous_id(&page.items, &meta.id).or_else(|| after.clone());
                        break 'pages;
                    }
                    disk = match cx.content_read(&space, &id, &path) {
                        Ok(bytes) => {
                            read += room;
                            Some(ContentHash::of(&bytes))
                        }
                        Err(HostError::NotFound(_)) => None,
                        Err(HostError::Invalid(_) | HostError::TooLarge(_)) => {
                            unwritable(&mut skipped, path);
                            break;
                        }
                        Err(error) => return fail::host(&error),
                    };
                }
                let entry = Recorded {
                    id: meta.id.clone(),
                    rev,
                    hash: hash.to_string(),
                };
                if disk.as_ref() == Some(hash) {
                    exported += 1;
                    sidecar.insert(path, entry);
                    break;
                }
                if disk.as_ref().is_some_and(|hash| {
                    before
                        .get(&path)
                        .is_none_or(|recorded| recorded.hash != hash.to_string())
                }) && !force.contains(&path)
                {
                    refused.push(path);
                    break;
                }
                let Some(document) = opened else {
                    opened = match cx.doc_get(&space, &meta.id) {
                        Ok(Some(document)) => Some(document),
                        Ok(None) => break,
                        Err(error) => return fail::host(&error),
                    };
                    if opened.as_ref().is_some_and(|doc| doc.write.path != path) {
                        disk = None;
                    }
                    continue;
                };
                let expect = disk.map_or(Expect::Absent, Expect::Hash);
                match cx.content_replace(&space, &id, &path, &document.write.bytes, expect) {
                    Ok(_) => {
                        exported += 1;
                        written.insert(path.clone());
                        sidecar.insert(path, entry);
                    }
                    // Changed while it was written: the person's, as above.
                    Err(HostError::Conflict { .. }) => refused.push(path),
                    Err(HostError::Invalid(_) | HostError::TooLarge(_)) => {
                        unwritable(&mut skipped, path)
                    }
                    Err(error) => return fail::host(&error),
                }
                break;
            }
            processed += 1;
        }
        match page.next {
            Some(next) => after = Some(next),
            None => break,
        }
    }
    // At the end of an export, the files of documents deleted since the folder last agreed: left
    // in place, and their entries kept, so an import refuses to bring the documents back unless
    // `force` names them. An entry with neither a file nor a document is dropped.
    let mut gone: Vec<String> = Vec::new();
    if stopped_after.is_none() {
        // Even a document on an earlier page may have been deleted while we exported.
        let existing = match crate::report::readable(
            cx,
            &space,
            sidecar.values().map(|entry| entry.id.clone()),
        ) {
            Ok(existing) => existing,
            Err(error) => return fail::host(&error),
        };
        sidecar.retain(|path, entry| {
            if existing.contains(&entry.id) {
                true
            } else if on_folder.contains_key(path) || written.contains(path) {
                gone.push(path.clone());
                true
            } else {
                false
            }
        });
    }
    if let Err(outcome) = write_sidecar(cx, &space, &id, &sidecar) {
        return outcome;
    }
    let mut outcome = success(json!({
        "space": space,
        "collection": id,
        "exported": exported,
        "refused": refused,
        "gone": gone,
        "skipped": skipped,
        "remaining": stopped_after.is_some(),
        "stoppedAfter": stopped_after,
        "sidecar": SIDECAR,
    }));
    if !refused.is_empty() {
        outcome = outcome.with_warning_details(
            "SOURCES_EXPORT_CHANGED",
            &format!(
                "{} file(s) were not overwritten: they changed in the folder since its last import or export",
                refused.len()
            ),
            json!({
                "paths": refused,
                "suggestion": "Run sources-import to bring the folder's edits into the store, or export again with force naming each path whose document should win.",
            }),
        );
    }
    if !gone.is_empty() {
        outcome = outcome.with_warning_details(
            "SOURCES_EXPORT_GONE",
            &format!(
                "{} file(s) have no document any more: they were left in the folder",
                gone.len()
            ),
            json!({
                "paths": gone,
                "suggestion": "Delete the files if the documents' removal stands, or import with force naming each path to bring its document back.",
            }),
        );
    }
    if stopped_after.is_some() {
        outcome = outcome.with_warning(
            "SOURCES_REMAINING",
            "the export stopped at the call's bytes; run it again with `after` set to `stoppedAfter` to write the rest",
        );
    }
    if let Some(why) = replaced {
        outcome = outcome.with_warning(
            "SOURCES_SIDECAR_REPLACED",
            &format!("the folder's {SIDECAR} did not read ({why}) and was written anew; what it recorded of deleted documents is gone, so check the import that follows"),
        );
    }
    if !skipped.is_empty() {
        outcome = outcome.with_warning_details(
            "SOURCES_EXPORT_SKIPPED",
            &format!("{} document(s) could not be written to the folder", skipped.len()),
            json!({
                "paths": skipped,
                "suggestion": "Move each document to a path its collection can hold as a file; reserved names and over-size files are never written.",
            }),
        );
    }
    outcome
}
