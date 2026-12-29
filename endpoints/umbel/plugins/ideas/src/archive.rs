//! `ideas-export` and `ideas-import` (specification, section 10, D179).
//!
//! The export reads every record of the four kinds in a fixed order (ideas by id, then wordings,
//! reviews and proposals) and answers them in pages; the last page holds a manifest whose digest
//! is over the canonical JSON of every item's `[kind, id, body, affirmed != null]`, with the body's
//! `restored` member left out. The import puts each item with `Expect::Absent`, never overwrites,
//! and affirms again, inside its own gated call, every wording the archive marks affirmed. A record
//! whose parent is missing or not readable is never written: it waits, and the import goes on, so
//! pages whose records need each other restore in rounds (#5555).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use umbel_sdk::{Cx, HostError, Level, Outcome, success};
use umbel_store::lane::{Decision, FindOrder, LaneRecord, MAX_FIND_LIMIT, RecordFind, RecordRef};
use umbel_store::{Origin, canonical_json};

use crate::capture::{MAX_TAGS, is_tag, statement_ok};
use crate::pack::Pack;
use crate::pending::pending;
use crate::records::{
    IDEA, IDEA_PREFIX, Idea, MAX_WORDINGS, PROPOSAL, PROPOSAL_PREFIX, REVIEW, REVIEW_PREFIX,
    SEEN_MAX, WORDING, Wording, origin_of, put_absent_about, read, wording_id,
};
use crate::{Call, budget, fail, ids, input};

/// The kinds, in the archive's order.
const KINDS: [&str; 4] = [IDEA, WORDING, REVIEW, PROPOSAL];
/// The archive's format.
const FORMAT: &str = "ideas-archive/1";
/// Items a page: default and most.
const DEFAULT_LIMIT: u64 = 500;
const MAX_LIMIT: u64 = 1000;
/// The most ids each of `differs`, `unaffirmed` and `waiting` lists.
const DIFFERS_MAX: usize = 100;

/// `{ "at", "level" }` of an affirmed wording's label, else `null`.
fn affirmed(record: &LaneRecord) -> Value {
    record
        .label
        .as_ref()
        .and_then(|label| label.affirmed.as_ref())
        .map_or(
            Value::Null,
            |affirmed| json!({ "at": affirmed.at, "level": affirmed.level }),
        )
}

/// Recovery information is local to a live review, never portable.
fn portable(kind: &str, body: &Value) -> Value {
    let mut body = body.clone();
    if kind == IDEA
        && let Some(map) = body.as_object_mut()
    {
        map.remove("reviewProgress");
        map.remove("foldTransfer");
    }
    if kind == PROPOSAL
        && let Some(effect) = body.get_mut("effect").and_then(Value::as_object_mut)
    {
        effect.remove("completion");
        effect.remove("completedBy");
        effect.remove("foldedBy");
    }
    if kind == PROPOSAL && body["state"] == "staged" {
        body["effect"] = Value::Null;
    }
    body
}

/// An item of the archive.
fn item(kind: &str, record: &LaneRecord) -> Value {
    json!({
        "kind": kind,
        "id": record.record.id,
        "body": portable(kind,&record.record.body),
        "affirmed": affirmed(record),
    })
}

/// `body` without its `restored` member.
fn without_restored(body: &Value) -> Value {
    let mut body = body.clone();
    if let Some(map) = body.as_object_mut() {
        map.remove("restored");
    }
    body
}

/// A body as an import writes it (amendment C3-10): a proposal loses its `effect`, and a staged
/// one becomes `unstaged`, so nothing an archive says about a past decision can be undone or
/// applied again, and nothing it stages skips the scan, the caps or another review's claim.
/// The manifest's digest is taken over the same form, so an archive still restores to its own.
fn as_imported(kind: &str, body: &Value) -> Value {
    let mut body = portable(kind, body);
    if kind == PROPOSAL
        && let Some(map) = body.as_object_mut()
    {
        map.insert("effect".to_owned(), Value::Null);
        if map.get("state").and_then(Value::as_str) == Some("staged") {
            map.insert("state".to_owned(), json!("unstaged"));
        }
    }
    body
}

/// One page of a kind, by id.
fn page_of(
    cx: &Cx,
    call: &Call,
    kind: &str,
    after: Option<String>,
    limit: u32,
) -> Result<umbel_store::lane::FindPage, HostError> {
    cx.record_find(
        &call.space,
        &RecordFind {
            kind: kind.to_owned(),
            keys: Vec::new(),
            standings: Vec::new(),
            verified_only: false,
            text: None,
            order: FindOrder::Id,
            after,
            limit,
            total: false,
        },
    )
}

/// The counts and digest of everything the caller may read, in the archive's order.
fn manifest(cx: &Cx, call: &Call) -> Result<Value, HostError> {
    let mut hash = Sha256::new();
    hash.update(b"[");
    let mut first = true;
    let mut counts = Map::new();
    let mut affirmed_count = 0u64;
    for kind in KINDS {
        let mut after = None;
        let mut count = 0u64;
        loop {
            let page = page_of(cx, call, kind, after.clone(), MAX_FIND_LIMIT)?;
            for record in &page.items {
                let is_affirmed = !affirmed(record).is_null();
                if is_affirmed {
                    affirmed_count += 1;
                }
                count += 1;
                if !first {
                    hash.update(b",");
                }
                first = false;
                let entry = json!([
                    kind,
                    record.record.id,
                    without_restored(&as_imported(kind, &record.record.body)),
                    is_affirmed
                ]);
                hash.update(canonical_json(&entry).as_bytes());
            }
            match page.next {
                Some(next) if !page.items.is_empty() => after = Some(next),
                _ => break,
            }
        }
        counts.insert(kind.to_owned(), json!(count));
    }
    counts.insert("affirmed".to_owned(), json!(affirmed_count));
    hash.update(b"]");
    let digest = format!("sha256:{}", ids::hex(&hash.finalize()));
    Ok(json!({
        "format": FORMAT,
        "counts": counts,
        "digest": digest,
    }))
}

/// Size probe only. SHA-256 always contributes the same number of bytes.
fn largest_manifest() -> Value {
    let mut counts = Map::new();
    for key in KINDS.into_iter().chain(["affirmed"]) {
        counts.insert(key.to_owned(), json!(u64::MAX));
    }
    json!({
        "format": FORMAT,
        "counts": counts,
        "digest": format!("sha256:{}", "0".repeat(64)),
    })
}

/// The export's cursor: the kind's index and the host's cursor within it.
fn parse_cursor(after: &str) -> Option<(usize, Option<String>)> {
    let (kind, rest) = after.split_once(':')?;
    let kind: usize = kind.parse().ok()?;
    if kind >= KINDS.len() {
        return None;
    }
    Some((kind, (!rest.is_empty()).then(|| rest.to_owned())))
}

const INVALID_EXPORT_CURSOR: &str = "is not a cursor ideas-export gave";

/// `ideas-export`.
pub(crate) fn export(input: &Value, cx: &Cx, call: &Call) -> Result<Outcome, Outcome> {
    let host = |error: HostError| fail::host(&error);
    let limit = input::integer(input, "limit", 1, MAX_LIMIT)?.unwrap_or(DEFAULT_LIMIT);
    let start = match input::string(input, "after")? {
        Some(cursor) => {
            parse_cursor(cursor).ok_or_else(|| fail::invalid("after", INVALID_EXPORT_CURSOR))?
        }
        None => (0, None),
    };
    let fill_error = |error: HostError| {
        if start.1.is_some() {
            crate::find::refused_cursor(&error, INVALID_EXPORT_CURSOR)
        } else {
            fail::host(&error)
        }
    };
    let (items, next) = fill(cx, call, start.clone(), limit).map_err(fill_error)?;
    let pending = pending(cx, call).map_err(host)?;
    let build = |items: &[Value], next: Option<&str>, manifest: Option<&Value>| {
        let mut data = json!({ "items": items });
        match (next, manifest) {
            (Some(next), _) => data["next"] = json!(next),
            (None, Some(manifest)) => data["manifest"] = manifest.clone(),
            (None, None) => {}
        }
        data["pending"] = pending.clone();
        success(data)
    };
    let budget = cx.call().output_budget;
    let total = items.len();
    let final_page = |items: &[Value]| -> Result<Outcome, Outcome> {
        Ok(build(items, None, Some(&manifest(cx, call).map_err(host)?)))
    };
    // A shortened refill can become the last page if records disappear.
    // Use the same test for both reads, keeping the single-item fallback exact.
    let candidate_page = |items: &[Value],
                          next: Option<&str>|
     -> Result<Option<Outcome>, Outcome> {
        if let Some(cursor) = next {
            return Ok(Some(budget::limited(
                build(items, Some(cursor), None),
                total.saturating_sub(items.len()),
                "items",
            )));
        }
        if let Some(limit) = budget
            && items.len() > 1
        {
            let largest = budget::size(&build(items, None, Some(&largest_manifest())));
            // Each kind and the affirmed count can shrink from 20 digits to one.
            // When the count widths could decide the fit, use the real manifest.
            let max_saving = (KINDS.len() as u64 + 1) * u64::from(u64::MAX.ilog10());
            if largest.saturating_sub(max_saving) > limit.saturating_sub(budget::METADATA_HEADROOM)
            {
                return Ok(None);
            }
        }
        final_page(items).map(Some)
    };
    let mut full = candidate_page(&items, next.as_deref())?;
    let (outcome, logged_items, logged_last_page) =
        if let Some(page) = full.take_if(|page| total <= 1 || budget::fits(page, budget)) {
            (page, total, next.is_none())
        } else {
            let (candidate, _) = budget::fit_count(total - 1, budget, |kept| {
                // A shortened page has a next page instead of the manifest.
                budget::limited(build(&items[..kept], Some(""), None), total - kept, "items")
            });
            let mut kept = candidate.max(1);
            loop {
                // The page again with the limit that fits, for the cursor after its last item.
                let (short_items, short_next) =
                    fill(cx, call, start.clone(), kept as u64).map_err(fill_error)?;
                let shown = short_items.len();
                let Some(outcome) = candidate_page(&short_items, short_next.as_deref())? else {
                    kept = (kept - 1).min(shown - 1);
                    continue;
                };
                if budget::fits(&outcome, budget) {
                    break (outcome, shown, short_next.is_none());
                }
                if shown <= 1 || kept <= 1 {
                    let full = match full {
                        Some(page) => page,
                        None => final_page(&items)?,
                    };
                    if budget::size(&outcome) >= budget::size(&full) {
                        break (full, items.len(), next.is_none());
                    }
                    break (outcome, shown, short_next.is_none());
                }
                kept = (kept - 1).min(shown - 1);
            }
        };
    cx.log(
        Level::Info,
        &format!("ideas-export: {logged_items} item(s), last page {logged_last_page}"),
    );
    Ok(outcome)
}

/// Up to `limit` items from `start`, and the cursor after them; `None` when nothing is left.
fn fill(
    cx: &Cx,
    call: &Call,
    start: (usize, Option<String>),
    limit: u64,
) -> Result<(Vec<Value>, Option<String>), HostError> {
    let (mut kind, mut after) = start;
    let mut items = Vec::new();
    while (items.len() as u64) < limit && kind < KINDS.len() {
        let room = (limit - items.len() as u64).min(u64::from(MAX_FIND_LIMIT));
        let page = page_of(cx, call, KINDS[kind], after.clone(), room as u32)?;
        items.extend(page.items.iter().map(|record| item(KINDS[kind], record)));
        match page.next {
            Some(next) if !page.items.is_empty() => after = Some(next),
            _ => {
                kind += 1;
                after = None;
            }
        }
    }
    if after.is_none() {
        while kind < KINDS.len() {
            if !page_of(cx, call, KINDS[kind], None, 1)?.items.is_empty() {
                break;
            }
            kind += 1;
        }
    }
    let next = (kind < KINDS.len()).then(|| format!("{kind}:{}", after.as_deref().unwrap_or("")));
    Ok((items, next))
}

/// A checked archive item.
struct Item {
    kind: &'static str,
    id: String,
    body: Value,
    affirmed: Option<(String, String)>,
}

fn check_item(index: usize, value: &Value, pack: &Pack) -> Result<Item, Outcome> {
    let bad = |field: &str, rule: &str| fail::invalid_item("items", index, field, rule);
    let kind = value
        .get("kind")
        .and_then(Value::as_str)
        .and_then(|kind| KINDS.iter().find(|k| **k == kind).copied())
        .ok_or_else(|| bad("kind", "must be idea, wording, review or proposal"))?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control))
        .ok_or_else(|| bad("id", "must be a record id"))?
        .to_owned();
    let body = value
        .get("body")
        .filter(|body| body.is_object())
        .cloned()
        .ok_or_else(|| bad("body", "must be an object"))?;
    let shaped = match kind {
        IDEA => idea_shaped(&id, &body),
        WORDING => wording_shaped(&id, &body, pack),
        REVIEW => {
            ids::is_id(&id, REVIEW_PREFIX)
                && body.get("id").and_then(Value::as_str) == Some(id.as_str())
                && matches!(
                    body.get("state").and_then(Value::as_str),
                    Some("open" | "closed")
                )
                && body
                    .get("by")
                    .and_then(Value::as_str)
                    .is_some_and(|by| !by.is_empty())
        }
        _ => {
            ids::is_id(&id, PROPOSAL_PREFIX)
                && body.get("id").and_then(Value::as_str) == Some(id.as_str())
                && body
                    .get("review")
                    .and_then(Value::as_str)
                    .is_some_and(|review| ids::is_id(review, REVIEW_PREFIX))
                && matches!(
                    body.get("state").and_then(Value::as_str),
                    Some("staged" | "unstaged" | "applied" | "pulled" | "skipped" | "undone")
                )
                && matches!(
                    body.get("decide").and_then(Value::as_str),
                    Some("affirm" | "decline" | "reword" | "duplicate" | "undo")
                )
        }
    };
    if !shaped {
        return Err(bad("body", "is not a body of its kind with this id"));
    }
    let affirmed = match value.get("affirmed") {
        None | Some(Value::Null) => None,
        Some(found) => {
            let at = found.get("at").and_then(Value::as_str);
            let level = found.get("level").and_then(Value::as_str);
            match (at, level, kind) {
                (Some(at), Some(level), WORDING) => Some((at.to_owned(), level.to_owned())),
                _ => {
                    return Err(bad(
                        "affirmed",
                        "must be null, or { at, level } on a wording",
                    ));
                }
            }
        }
    };
    Ok(Item {
        kind,
        id,
        body,
        affirmed,
    })
}

/// An idea's body under 4.2: its id, state, counts within their caps, and the ids it names.
fn idea_shaped(id: &str, body: &Value) -> bool {
    let Some(idea) = Idea::parse(body) else {
        return false;
    };
    ids::is_id(id, IDEA_PREFIX)
        && idea.id == id
        && matches!(idea.state.as_str(), "live" | "declined" | "folded")
        && idea.held >= 1
        && idea.wordings >= idea.held
        && idea.wordings <= MAX_WORDINGS
        && idea.sightings >= 1
        && idea.seen.len() <= SEEN_MAX
        && idea
            .into
            .as_deref()
            .is_none_or(|into| ids::is_id(into, IDEA_PREFIX))
        && idea
            .staged
            .as_deref()
            .is_none_or(|staged| ids::is_id(staged, PROPOSAL_PREFIX))
}

/// A wording's body under 4.1: `<idea id>.<n>`, the statement rule, a type of the pack, the tag
/// rule, and the role and `said` enums.
fn wording_shaped(id: &str, body: &Value, pack: &Pack) -> bool {
    let Some(wording) = Wording::parse(body) else {
        return false;
    };
    let mut sorted = wording.tags.clone();
    sorted.sort();
    sorted.dedup();
    ids::is_id(&wording.idea, IDEA_PREFIX)
        && wording.n >= 1
        && wording.n <= MAX_WORDINGS
        && crate::records::wording_id(&wording.idea, wording.n) == id
        && statement_ok(&wording.statement, pack)
        && pack.has_type(&wording.kind)
        && sorted == wording.tags
        && wording.tags.len() <= MAX_TAGS
        && wording.tags.iter().all(|tag| is_tag(tag))
        && matches!(
            wording.role.as_str(),
            "held" | "superseded" | "declined" | "folded" | "withdrawn"
        )
        && matches!(wording.said.as_str(), "person" | "agent" | "unknown")
        && body.get("said").and_then(Value::as_str).is_some()
        && wording
            .proposal
            .as_deref()
            .is_none_or(|proposal| ids::is_id(proposal, PROPOSAL_PREFIX))
}

fn counts() -> Map<String, Value> {
    KINDS.iter().map(|k| ((*k).to_owned(), json!(0))).collect()
}

fn bump(map: &mut Map<String, Value>, kind: &str) {
    let n = map.get(kind).and_then(Value::as_u64).unwrap_or(0);
    map.insert(kind.to_owned(), json!(n + 1));
}

/// Whether the host refused a put because a record it is about is missing or not readable by the
/// writer: one answer for both (#3417). The host's code also covers a target it cannot accept at
/// all, which no later page mends, so the rule is read from its message, as `fail::no_token` does.
fn parent_missing(error: &HostError) -> bool {
    matches!(error, HostError::Invalid(message)
        if message.starts_with("RECORD_ACCESS_TARGET_INVALID") && message.contains("does not exist"))
}

/// Adds `RECORDS_WAITING` when `count` records were left out for a parent. One message covers a
/// missing and an unreadable parent (#3417). With nothing `added` it says why they
/// wait, since another import of the same page alone cannot help.
fn warn_waiting(outcome: Outcome, count: u64, added: bool) -> Outcome {
    if count == 0 {
        return outcome;
    }
    let message = if added {
        format!(
            "{count} record(s) wait for a parent and were not written: import the remaining pages, then this one again"
        )
    } else {
        format!(
            "{count} record(s) wait and nothing new was added: their parents are not in the pages imported so far or cannot be read; import any page not imported yet, and stop once a whole round of pages adds nothing"
        )
    };
    outcome.with_warning_details("RECORDS_WAITING", &message, json!({ "count": count }))
}

/// `ideas-import`.
pub(crate) fn import(input: &Value, cx: &Cx, call: &Call) -> Result<Outcome, Outcome> {
    let pack = Pack::read(cx)?;
    let host = |error: HostError| fail::host(&error);
    let Some(list) = input.get("items").and_then(Value::as_array) else {
        return Err(fail::invalid("items", "must be an array of archive items"));
    };
    if list.is_empty() || list.len() as u64 > MAX_LIMIT {
        return Err(fail::invalid("items", "must hold 1 to 1000 items"));
    }
    let items = list
        .iter()
        .enumerate()
        .map(|(index, value)| check_item(index, value, &pack))
        .collect::<Result<Vec<_>, _>>()?;
    let given = match input.get("manifest") {
        None | Some(Value::Null) => None,
        Some(manifest) => Some(
            manifest
                .get("digest")
                .and_then(Value::as_str)
                .filter(|_| manifest.get("format").and_then(Value::as_str) == Some(FORMAT))
                .ok_or_else(|| {
                    fail::invalid(
                        "manifest",
                        "must be an ideas-archive/1 manifest with a digest",
                    )
                })?
                .to_owned(),
        ),
    };
    let verify = input::boolean(input, "verify")?.unwrap_or(true);
    let observed_at = crate::records::now(cx)?;

    let (mut added, mut same) = (counts(), counts());
    let mut differs: Vec<String> = Vec::new();
    let mut differs_count = 0u64;
    let mut affirmed = 0u64;
    let mut unaffirmed: Vec<String> = Vec::new();
    let mut unaffirmed_count = 0u64;
    let mut waiting: Vec<String> = Vec::new();
    let mut waiting_count = 0u64;
    let raw_targets: Vec<Vec<RecordRef>> = items
        .iter()
        .map(|item| {
            let body = as_imported(item.kind, &item.body);
            import_targets(item.kind, &item.id, &body)
        })
        .collect();
    let components = import_components(&items, &raw_targets);
    if components.iter().any(|comp| comp.len() > 1) {
        return Err(fail::invalid(
            "items",
            "contains a cycle of record references",
        ));
    }
    let mut access_cache: BTreeMap<RecordRef, Option<Vec<String>>> = BTreeMap::new();
    for idx in components.into_iter().flatten() {
        let item = &items[idx];
        let mut body = as_imported(item.kind, &item.body);
        let wanted = without_restored(&body);
        if let (Some((at, level)), Some(map)) = (&item.affirmed, body.as_object_mut())
            && !map.contains_key("restored")
        {
            map.insert(
                "restored".to_owned(),
                json!({ "affirmedAt": at, "level": level }),
            );
        }
        // What only an import writes: the archive's affirmation, kept in the body it puts.
        let restored = body.get("restored").cloned();
        let origin = if item.kind == WORDING {
            origin_of(
                body.get("said")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown"),
            )
        } else {
            Origin::UserStated
        };
        let targets = reduce_import_targets(cx, call, raw_targets[idx].clone(), &mut access_cache)?;
        let wrote = match targets {
            Some(targets) => match put_absent_about(
                cx,
                call,
                item.kind,
                &item.id,
                body,
                origin,
                &observed_at,
                targets,
            ) {
                Ok(wrote) => Some(wrote),
                Err(error) if parent_missing(&error) => None,
                Err(error) => return Err(host(error)),
            },
            // Too many parents to name in one put, and one of them is not there: nothing is put.
            None => read(cx, call, item.kind, &item.id)
                .map_err(host)?
                .map(|_| false),
        };
        let Some(wrote) = wrote else {
            // Nothing was written. A child of this record waits the same way in its turn.
            waiting_count += 1;
            if waiting.len() < DIFFERS_MAX {
                waiting.push(item.id.clone());
            }
            continue;
        };
        if wrote {
            access_cache.remove(&RecordRef::new(item.kind, &item.id));
        }
        // An existing wording is affirmed only when an import wrote it with this affirmation:
        // a run of this import that a refusal stopped. A seed the import did not write, or one
        // that differs, is never affirmed by an archive's say-so (section 13).
        let mut ours = wrote;
        if wrote {
            bump(&mut added, item.kind);
        } else {
            let existing = read(cx, call, item.kind, &item.id).map_err(host)?;
            ours = item.affirmed.is_some()
                && existing.as_ref().is_some_and(|existing| {
                    existing.record.body.get("restored").cloned() == restored
                        && without_restored(&existing.record.body) == wanted
                });
            if existing.is_some_and(|existing| {
                without_restored(&as_imported(item.kind, &existing.record.body)) == wanted
            }) {
                bump(&mut same, item.kind);
            } else {
                differs_count += 1;
                if differs.len() < DIFFERS_MAX {
                    differs.push(item.id.clone());
                }
            }
        }
        if item.affirmed.is_some() {
            if ours {
                cx.record_decide(&call.space, WORDING, &item.id, Decision::Affirm)
                    .map_err(host)?;
                affirmed += 1;
            } else {
                unaffirmed_count += 1;
                if unaffirmed.len() < DIFFERS_MAX {
                    unaffirmed.push(item.id.clone());
                }
            }
        }
    }
    let matches = match (&given, verify) {
        (Some(digest), true) => {
            let ours = manifest(cx, call).map_err(host)?;
            json!(ours["digest"].as_str() == Some(digest.as_str()))
        }
        _ => Value::Null,
    };
    cx.log(
        Level::Info,
        &format!(
            "ideas-import: {} item(s), {differs_count} differ, {affirmed} affirmed, {waiting_count} waiting",
            items.len()
        ),
    );
    let pending = pending(cx, call).map_err(host)?;
    let any_added = added.values().any(|n| n.as_u64() != Some(0));
    let outcome = success(json!({
        "added": added,
        "same": same,
        "differs": { "ids": differs, "count": differs_count },
        "affirmed": affirmed,
        "unaffirmed": { "ids": unaffirmed, "count": unaffirmed_count },
        "waiting": { "ids": waiting, "count": waiting_count },
        "matches": matches,
        "pending": pending,
    }));
    Ok(warn_waiting(outcome, waiting_count, any_added))
}

/// All parent records that an imported item is about (D169, #3417), passed directly to the host's
/// transactional inheritance check (never silently dropped when absent or unreadable).
fn import_targets(kind: &str, id: &str, body: &Value) -> Vec<RecordRef> {
    let mut targets = Vec::new();
    let mut push = |target: RecordRef| {
        if (target.kind != kind || target.id != id) && !targets.contains(&target) {
            targets.push(target);
        }
    };
    match kind {
        IDEA => {
            if let Some(into) = body.get("into").and_then(Value::as_str) {
                push(RecordRef::new(IDEA, into));
            }
        }
        WORDING => {
            if let Some(idea) = body.get("idea").and_then(Value::as_str) {
                push(RecordRef::new(IDEA, idea));
            }
            if let Some(proposal) = body.get("proposal").and_then(Value::as_str) {
                push(RecordRef::new(PROPOSAL, proposal));
            }
            if let Some(offered) = body.get("offered").and_then(Value::as_array) {
                for cand in offered {
                    if let (Some(cand_idea), Some(cand_n)) = (
                        cand.get("idea").and_then(Value::as_str),
                        cand.get("n").and_then(Value::as_u64),
                    ) {
                        push(RecordRef::new(WORDING, wording_id(cand_idea, cand_n)));
                    }
                }
            }
        }
        PROPOSAL => {
            if let Some(review) = body.get("review").and_then(Value::as_str) {
                push(RecordRef::new(REVIEW, review));
            }
            if let Some(idea) = body.get("idea").and_then(Value::as_str) {
                push(RecordRef::new(IDEA, idea));
                let decide = body.get("decide").and_then(Value::as_str).unwrap_or("");
                if matches!(decide, "affirm" | "decline" | "reword")
                    && let Some(version) = body.get("version").and_then(Value::as_u64)
                {
                    push(RecordRef::new(WORDING, wording_id(idea, version)));
                }
            }
            if let Some(keep) = body.get("keep").and_then(Value::as_str) {
                push(RecordRef::new(IDEA, keep));
            }
            if let Some(target) = body.get("target").and_then(Value::as_str) {
                let target_kind = if ids::is_id(target, PROPOSAL_PREFIX) {
                    PROPOSAL
                } else {
                    REVIEW
                };
                push(RecordRef::new(target_kind, target));
            }
        }
        _ => {}
    }
    targets
}

/// Partition `items` into strongly connected components in parent-before-child topological order
/// (Tarjan's algorithm) so parents present in the archive batch are always inserted before their
/// children, and the caller can reject any component with `comp.len() > 1` (cyclic references).
fn import_components(items: &[Item], raw_targets: &[Vec<RecordRef>]) -> Vec<Vec<usize>> {
    let mut by_ref: BTreeMap<RecordRef, usize> = BTreeMap::new();
    for (idx, item) in items.iter().enumerate() {
        by_ref
            .entry(RecordRef::new(item.kind, &item.id))
            .or_insert(idx);
    }
    let deps: Vec<Vec<usize>> = raw_targets
        .iter()
        .enumerate()
        .map(|(idx, targets)| {
            let mut out = Vec::new();
            for target in targets {
                if let Some(&parent) = by_ref.get(target)
                    && parent != idx
                    && !out.contains(&parent)
                {
                    out.push(parent);
                }
            }
            out
        })
        .collect();

    struct Tarjan<'a> {
        deps: &'a [Vec<usize>],
        index: usize,
        indices: Vec<Option<usize>>,
        lowlink: Vec<usize>,
        on_stack: Vec<bool>,
        stack: Vec<usize>,
        components: Vec<Vec<usize>>,
    }
    impl Tarjan<'_> {
        fn visit(&mut self, v: usize) {
            self.indices[v] = Some(self.index);
            self.lowlink[v] = self.index;
            self.index += 1;
            self.stack.push(v);
            self.on_stack[v] = true;
            for &w in &self.deps[v] {
                if self.indices[w].is_none() {
                    self.visit(w);
                    self.lowlink[v] = self.lowlink[v].min(self.lowlink[w]);
                } else if self.on_stack[w] {
                    self.lowlink[v] = self.lowlink[v].min(self.indices[w].unwrap_or(usize::MAX));
                }
            }
            if Some(self.lowlink[v]) == self.indices[v] {
                let mut comp = Vec::new();
                while let Some(w) = self.stack.pop() {
                    self.on_stack[w] = false;
                    comp.push(w);
                    if w == v {
                        break;
                    }
                }
                comp.sort_unstable();
                self.components.push(comp);
            }
        }
    }

    let n = items.len();
    let mut state = Tarjan {
        deps: &deps,
        index: 0,
        indices: vec![None; n],
        lowlink: vec![0; n],
        on_stack: vec![false; n],
        stack: Vec::new(),
        components: Vec::new(),
    };
    for v in 0..n {
        if state.indices[v].is_none() {
            state.visit(v);
        }
    }
    state.components
}

fn read_cached_access(
    cx: &Cx,
    call: &Call,
    target: &RecordRef,
    cache: &mut BTreeMap<RecordRef, Option<Vec<String>>>,
) -> Result<Option<Vec<String>>, HostError> {
    if let Some(found) = cache.get(target) {
        return Ok(found.clone());
    }
    let access = read(cx, call, &target.kind, &target.id)?.map(|r| r.record.envelope.access);
    cache.insert(target.clone(), access.clone());
    Ok(access)
}

/// Keep all targets when `targets.len() <= MAX_ACCESS_REFS`; otherwise compute an exact minimal
/// narrowing subset over the targets' stored access sets. `None` when a target is missing or not
/// readable: the record waits, and is never put naming only some of its parents, since the rest
/// would then go unchecked if the missing one arrived before the put.
fn reduce_import_targets(
    cx: &Cx,
    call: &Call,
    targets: Vec<RecordRef>,
    cache: &mut BTreeMap<RecordRef, Option<Vec<String>>>,
) -> Result<Option<Vec<RecordRef>>, Outcome> {
    if targets.len() <= umbel_store::lane::MAX_ACCESS_REFS {
        return Ok(Some(targets));
    }
    // An id the host cannot accept is put alone, for the host to refuse: no later page mends it.
    if let Some(malformed) = targets.iter().find(|target| target.check().is_err()) {
        return Ok(Some(vec![malformed.clone()]));
    }
    let mut private: Vec<(Vec<String>, RecordRef)> = Vec::new();
    let mut first_space: Option<RecordRef> = None;
    let mut seen = BTreeSet::new();
    for target in targets {
        let Some(access) =
            read_cached_access(cx, call, &target, cache).map_err(|e| fail::host(&e))?
        else {
            return Ok(None);
        };
        if !seen.insert(access.clone()) {
            continue;
        }
        if access.iter().any(|token| token == "space") {
            if first_space.is_none() {
                first_space = Some(target);
            }
        } else {
            private.push((access, target));
        }
    }
    private.sort_by(|a, b| a.0.len().cmp(&b.0.len()).then_with(|| a.0.cmp(&b.0)));
    let mut iter = private.into_iter();
    let Some((mut running, first)) = iter.next() else {
        return Ok(Some(first_space.into_iter().collect()));
    };
    let mut chosen = vec![first];
    for (access, target) in iter {
        if running.is_empty() {
            break;
        }
        let next = umbel_store::meet_access(&running, &access);
        if next != running {
            chosen.push(target);
            running = next;
        }
    }
    if chosen.len() > umbel_store::lane::MAX_ACCESS_REFS {
        return Err(fail::invalid(
            "items",
            "references more narrowing access sets than a single imported record can inherit",
        ));
    }
    Ok(Some(chosen))
}
