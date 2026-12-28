//! Parts and the digest (specification, section 8.3).
//!
//! A part is a group: the review's staged proposals with one `group` value, in the order
//! `duplicate`, `reword`, `affirm`, `decline`, `undo`, then by idea id (or target id). Parts are
//! ordered by group name; `"*"` is the whole review, its parts in order.
//!
//! The digest of a part is `sha256:` of the canonical JSON of the pack's page settings
//! (`["page", page_items, page_chars]`, amendment C4-14), then `[proposal id, content hash]` for
//! each proposal in order, then `[idea id, state, held n, standing, flags]` for every idea a
//! proposal names, by id, the last two its held wording's (amendment C4-10). A proposal staged,
//! replaced or unstaged, an idea folded, declined or reworded, or a named wording's standing or
//! flags changed, changes it; a sighting, or a proposal staged in another review, does not. So
//! every input to an item's text on the page is under the digest the person confirms.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError, Outcome};
use umbel_store::lane::LaneRecord;
use umbel_store::{ContentHash, canonical_json};

use super::{Stored, by_decide, rank};
use crate::pack::{Limits, Pack};
use crate::records::{Idea, WORDING, read, read_idea};
use crate::{Call, fail};

/// The whole review as one part.
pub(crate) const WHOLE: &str = "*";

/// One part: its group and its proposals in order.
#[derive(Debug, Clone)]
pub(crate) struct Part {
    pub(crate) name: String,
    pub(crate) items: Vec<Stored>,
}

/// What a digest reads beside the proposals: the pack's page settings, `["page", page_items,
/// page_chars]`, which place the page breaks (amendment C4-14); and the ideas, each read once a
/// call: its entry, `[id, state, held, standing, flags]`, with `null`s for what cannot be read.
#[derive(Debug)]
pub(crate) struct Ideas {
    pub(super) page: Value,
    pub(super) targets: BTreeMap<String, Vec<Stored>>,
    pub(super) seen: BTreeMap<String, Value>,
}

impl Ideas {
    /// For a call that has read the pack.
    pub(crate) fn of(limits: &Limits) -> Self {
        Self {
            page: json!(["page", limits.page_items, limits.page_chars]),
            seen: BTreeMap::new(),
            targets: BTreeMap::new(),
        }
    }

    /// For a call that has not.
    pub(crate) fn read(cx: &Cx) -> Result<Self, Outcome> {
        Ok(Self::of(&Pack::read(cx)?.limits))
    }

    /// Seed an idea and its held wording that this call already read, so the digest does not read
    /// them again.
    pub(crate) fn note(&mut self, idea: &Idea, held: &LaneRecord) {
        let standing = crate::label::pass(held.label.as_ref()).0;
        let flags = fail::flag_names(&held.flags);
        self.seen
            .entry(idea.id.clone())
            .or_insert_with(|| json!([idea.id, idea.state, idea.held, standing, flags]));
    }

    fn get(&mut self, cx: &Cx, call: &Call, id: &str) -> Result<Value, HostError> {
        if let Some(entry) = self.seen.get(id) {
            return Ok(entry.clone());
        }
        let entry = match read_idea(cx, call, id)? {
            Some(stored) => {
                // The held wording's standing and flags: what an item shows of it beside its
                // statement, which is fixed for its `n` (D160).
                let (standing, flags) = match read(cx, call, WORDING, &stored.idea.held_id())? {
                    Some(record) => (
                        crate::label::pass(record.label.as_ref()).0,
                        fail::flag_names(&record.flags),
                    ),
                    None => (Value::Null, Value::Null),
                };
                json!([id, stored.idea.state, stored.idea.held, standing, flags])
            }
            None => json!([id, null, null, null, null]),
        };
        self.seen.insert(id.to_owned(), entry.clone());
        Ok(entry)
    }
}

/// A review's staged proposals as parts, in order.
pub(crate) fn split(staged: Vec<Stored>) -> Vec<Part> {
    let mut groups: BTreeMap<String, Vec<Stored>> = BTreeMap::new();
    for stored in staged {
        groups
            .entry(stored.proposal.group.clone())
            .or_default()
            .push(stored);
    }
    groups
        .into_iter()
        .map(|(name, mut items)| {
            items.sort_by(|a, b| {
                (
                    rank(&a.proposal.decide),
                    a.proposal.subject(),
                    &a.proposal.id,
                )
                    .cmp(&(
                        rank(&b.proposal.decide),
                        b.proposal.subject(),
                        &b.proposal.id,
                    ))
            });
            Part { name, items }
        })
        .collect()
}

/// The proposals of a part by name, `"*"` for all of them; empty for a group with none staged.
pub(crate) fn select<'a>(parts: &'a [Part], name: &str) -> Vec<&'a Stored> {
    parts
        .iter()
        .filter(|part| name == WHOLE || part.name == name)
        .flat_map(|part| part.items.iter())
        .collect()
}

/// The digest of `items` in order.
pub(crate) fn digest(
    cx: &Cx,
    call: &Call,
    items: &[&Stored],
    ideas: &mut Ideas,
) -> Result<String, HostError> {
    let mut entries: Vec<Value> = vec![ideas.page.clone()];
    entries.extend(
        items
            .iter()
            .map(|stored| json!([stored.proposal.id, stored.hash.as_str()])),
    );
    let named: BTreeSet<&str> = items
        .iter()
        .flat_map(|stored| {
            [
                stored.proposal.idea.as_deref(),
                stored.proposal.keep.as_deref(),
            ]
        })
        .flatten()
        .collect();
    for id in named {
        entries.push(ideas.get(cx, call, id)?);
    }
    // An undo's target as it stands (C3-12): a proposal's content hash, or a review's applied
    // proposals by id, so a target undone or applied again after the digest changes it.
    let targets: BTreeSet<&str> = items
        .iter()
        .filter_map(|stored| stored.proposal.target.as_deref())
        .collect();
    for target in targets {
        if crate::ids::is_id(target, crate::records::PROPOSAL_PREFIX) {
            let record = super::read_proposal(cx, call, target)?;
            let hash = record.as_ref().map(|found| found.hash.clone());
            ideas.targets.insert(
                target.to_owned(),
                record
                    .into_iter()
                    .filter(|r| r.proposal.state == "applied")
                    .collect(),
            );
            entries.push(json!([target, hash.as_ref().map(ContentHash::as_str)]));
        } else {
            let members = super::in_review(cx, call, target, &["applied"])?;
            let mut applied: Vec<String> = members
                .iter()
                .map(|found| found.proposal.id.clone())
                .collect();
            ideas.targets.insert(target.to_owned(), members);
            applied.sort();
            entries.push(json!([target, applied]));
        }
    }
    Ok(
        ContentHash::of(canonical_json(&Value::from(entries)).as_bytes())
            .as_str()
            .to_owned(),
    )
}

/// Each part as staging and showing list it: `{ part, count, digest }`, with `counts` when
/// `counts` is set; and the digest of the whole.
pub(crate) fn listed(
    cx: &Cx,
    call: &Call,
    parts: &[Part],
    counts: bool,
    ideas: &mut Ideas,
) -> Result<(Vec<Value>, String), HostError> {
    let mut listed = Vec::with_capacity(parts.len());
    for part in parts {
        let items: Vec<&Stored> = part.items.iter().collect();
        let mut entry = json!({
            "part": part.name,
            "count": items.len(),
            "digest": digest(cx, call, &items, ideas)?,
        });
        if counts {
            entry["counts"] = by_decide(items.iter().map(|s| s.proposal.decide.as_str()));
        }
        listed.push(entry);
    }
    let whole = digest(cx, call, &select(parts, WHOLE), ideas)?;
    Ok((listed, whole))
}

/// Check a part's name: a group (`[a-z0-9-]`, 1 to 64) or `"*"`.
pub(crate) fn check_part(field: &str, part: &str) -> Result<(), Outcome> {
    if part == WHOLE || is_group(part) {
        Ok(())
    } else {
        Err(fail::invalid(
            field,
            "must be a group (1 to 64 of a-z, 0-9 and -) or \"*\" for the whole review",
        ))
    }
}

/// Whether `group` is 1 to 64 characters of `[a-z0-9-]`.
pub(crate) fn is_group(group: &str) -> bool {
    (1..=64).contains(&group.len())
        && group
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A part read for a decision: the review's staged proposals, the part's own in order, and the
/// digest recomputed. `CONFLICT` when it is not `digest`; `QUOTA_EXCEEDED` for `"*"` past
/// `part_max`.
pub(crate) fn confirmed(
    cx: &Cx,
    call: &Call,
    review: &str,
    part: &str,
    digest_given: &str,
    limits: &Limits,
) -> Result<(Vec<Stored>, Ideas), Outcome> {
    let part_max = limits.part_max;
    let host = |error: HostError| fail::host(&error);
    let readable = crate::ids::is_id(review, crate::records::REVIEW_PREFIX)
        && super::read_review(cx, call, review)
            .map_err(host)?
            .is_some();
    if !readable {
        return Err(fail::review_not_found(Some(review)));
    }
    let staged = super::in_review(cx, call, review, &["staged"]).map_err(host)?;
    let parts = split(staged);
    let items: Vec<Stored> = select(&parts, part).into_iter().cloned().collect();
    if part == WHOLE && items.len() as u64 > part_max {
        return Err(fail::whole_too_large(items.len(), part_max));
    }
    let refs: Vec<&Stored> = items.iter().collect();
    let mut ideas = Ideas::of(limits);
    super::stage::prefetch_digest(cx, call, &items, &mut ideas).map_err(host)?;
    let found = digest(cx, call, &refs, &mut ideas).map_err(host)?;
    if items.iter().any(|s| {
        s.plan.as_ref().is_some_and(|p| {
            p.part() != part
                || (found == digest_given
                    && items
                        .iter()
                        // One a refused confirmation gave back names who staged it there.
                        .any(|other| {
                            other.plan.is_none()
                                && other.proposal.decide != "affirm"
                                && other.proposal.effect.is_none()
                        }))
        })
    }) && items.iter().any(|s| s.proposal.decide != "affirm")
    {
        return Err(fail::unfinished_group());
    }
    if found != digest_given {
        if items.is_empty() {
            let done = completed(cx, call, review, part, |d| d == digest_given).map_err(host)?;
            if !done.is_empty()
                && parts.is_empty()
                && super::read_review(cx, call, review)
                    .map_err(host)?
                    .is_some_and(|r| r.review.state == "open")
            {
                return Ok((items, ideas));
            }
            for row in done {
                if let Some(keys) = row
                    .proposal
                    .effect
                    .as_ref()
                    .and_then(|e| e["completion"]["keeps"].as_array())
                {
                    for k in keys.iter().filter_map(Value::as_str) {
                        if read_idea(cx, call, k)
                            .map_err(host)?
                            .is_some_and(|s| s.idea.progress.contains_key(&row.proposal.id))
                        {
                            return Ok((items, ideas));
                        }
                    }
                }
            }
        }
        // A partial plan batch can leave unplanned rows. Those are eligible only
        // if restoring the confirmed hashes reproduces the entire original part.
        let mut original = items.clone();
        let mut planned = 0;
        for item in &mut original {
            if let Some(plan) = &item.plan {
                if !plan.matches(call, part, digest_given) || !plan.accepts(item, &ideas) {
                    return Err(fail::part_changed());
                }
                item.hash = plan.original.clone();
                planned += 1;
            }
        }
        if planned == 0
            || (planned != items.len()
                && digest(cx, call, &original.iter().collect::<Vec<_>>(), &mut ideas)
                    .map_err(host)?
                    != digest_given)
        {
            return Err(fail::part_changed());
        }
    }
    Ok((items, ideas))
}

/// A lost answer after the last proposal mark can still need cleanup or closure.
pub(super) fn completed(
    cx: &Cx,
    call: &Call,
    review: &str,
    part: &str,
    matches_digest: impl Fn(&str) -> bool,
) -> Result<Vec<Stored>, HostError> {
    Ok(
        super::in_review(cx, call, review, &["applied", "skipped", "pulled"])?
            .into_iter()
            .filter(|s| {
                s.proposal.effect.as_ref().is_some_and(|e| {
                    let c = &e["completion"];
                    c["part"] == part
                        && c["digest"].as_str().is_some_and(&matches_digest)
                        && c["caller"] == call.principal
                })
            })
            .collect(),
    )
}
