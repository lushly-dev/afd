//! `ideas-review-stage` (specification, section 8.1): up to `stage_max` proposals in one call,
//! each with a reason, a group and a confidence. Nothing changes until the person confirms.
//!
//! 1. Every proposal is checked, against its shape and then against the store; any fault
//!    refuses the whole call and writes nothing.
//! 2. The review: the one named, the caller's newest open one, or a new one (`"new"`).
//! 3. A proposal on an idea with one staged in the same review replaces it; one staged in
//!    another open review refuses the call with `CONFLICT`.
//! 4. The review's and each group's caps hold after the call, else `QUOTA_EXCEEDED`.
//! 5. Each proposal is put, then the ones it replaces are unstaged.
//!
//! With `idempotencyKey` the review and the proposals take ids derived from the key (4.5): a
//! call sent again finds what the first wrote, completes what it did not, and answers the whole.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError, Level, Outcome, RecordPut, RecordPutOptions, success};
use umbel_store::lane::{
    LaneRecord, MAX_ACCESS_REFS, MAX_KEY_VALUES, RecordRef, Standing, match_digest,
};
use umbel_store::{Expect, Origin, RecordMeta};

use super::parts::{Ideas, is_group, listed, split};
use super::{
    DECIDES, Proposal, READ_CAP, Review, Stored, by_decide, close_if_empty, find_all, in_review,
    newest_open, proposals, read_proposal, read_review, scan, set_review_state, staged_on_many,
};
use crate::capture::{HOST_PUTS_MAX, statement_ok};
use crate::pack::Pack;
use crate::pending::{count, key, pending};
use crate::records::{
    IDEA, IDEA_PREFIX, Idea, PROPOSAL, PROPOSAL_PREFIX, REVIEW, REVIEW_PREFIX, WORDING, Wording,
    access_admits_all, envelope, now, read, read_idea, wording_id,
};
use crate::{Call, fail, ids, input};

/// The most characters of a reason.
const REASON_CHARS: usize = 200;
/// The most characters of a review's name.
const NAME_CHARS: usize = 64;
/// Minimum batch size before a whole-kind count-and-scan prefetch beats point reads.
const PREFETCH_MIN: usize = 16;
/// Maximum ratio of stored records to needed ids before prefetching the whole kind.
const PREFETCH_RATIO: u64 = 4;
/// Hard ceiling on stored records fetched by a whole-kind prefetch.
const PREFETCH_MAX: u64 = 2_000;

type PutOutcome = Result<RecordMeta, HostError>;

/// Send one `record_put_many` chunk and pair each result with its caller tag.
pub(super) fn put_chunk<T>(
    cx: &Cx,
    call: &Call,
    puts: Vec<RecordPut>,
    tags: Vec<T>,
) -> Result<Vec<(PutOutcome, T)>, HostError> {
    let expected = tags.len();
    let results = cx.record_put_many(&call.space, puts)?;
    if results.len() != expected {
        return Err(HostError::Corrupt(format!(
            "the host answered {} results for {} puts",
            results.len(),
            expected
        )));
    }
    Ok(results.into_iter().zip(tags).collect())
}

/// One proposal as the caller sent it, checked for shape.
#[derive(Debug, Clone)]
struct Draft {
    decide: String,
    idea: Option<String>,
    version: Option<u64>,
    statement: Option<String>,
    keep: Option<String>,
    target: Option<String>,
    reason: String,
    group: String,
    confidence: String,
}

impl Draft {
    /// Whether a proposal the first call wrote is this one.
    fn same_as(&self, proposal: &Proposal) -> bool {
        let digest = |s: Option<&str>| s.and_then(match_digest);
        self.decide == proposal.decide
            && self.idea == proposal.idea
            && self.keep == proposal.keep
            && self.target == proposal.target
            && digest(self.statement.as_deref()) == digest(proposal.statement.as_deref())
            && (self.version.is_none() || self.version == proposal.version)
    }
}

fn shape(index: usize, item: &Value, pack: &Pack) -> Result<Draft, Outcome> {
    let bad = |field: &str, rule: &str| fail::invalid_item("proposals", index, field, rule);
    let text = |field: &str| -> Result<Option<String>, Outcome> {
        match item.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(bad(field, "must be a string")),
        }
    };
    let decide = text("decide")?
        .filter(|d| DECIDES.contains(&d.as_str()))
        .ok_or_else(|| {
            bad(
                "decide",
                "must be affirm, decline, reword, duplicate or undo",
            )
            .with_error_details(json!({
                "field": format!("proposals[{index}].decide"),
                "index": index,
                "valid": DECIDES,
            }))
        })?;
    let idea_id = |field: &str| -> Result<String, Outcome> {
        text(field)?
            .filter(|id| ids::is_id(id, IDEA_PREFIX))
            .ok_or_else(|| bad(field, "must name an idea by its id"))
    };
    let version = match item.get("version") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|n| *n >= 1)
                .ok_or_else(|| bad("version", "must be an integer from 1"))?,
        ),
    };
    let mut draft = Draft {
        decide: decide.clone(),
        idea: None,
        version: None,
        statement: None,
        keep: None,
        target: None,
        reason: String::new(),
        group: decide.clone(),
        confidence: "medium".to_owned(),
    };
    match decide.as_str() {
        "affirm" | "decline" | "reword" => {
            draft.idea = Some(idea_id("idea")?);
            // A decision always names a wording (the plan's decision 25).
            draft.version =
                Some(version.ok_or_else(|| bad("version", "is required: name the wording"))?);
            if decide == "reword" {
                let statement = text("statement")?.unwrap_or_default();
                if !statement_ok(&statement, pack) {
                    return Err(bad(
                        "statement",
                        &format!(
                            "must be 1 to {} characters on one line, with a word in it",
                            pack.limits.statement_chars
                        ),
                    ));
                }
                draft.statement = Some(statement);
            }
        }
        "duplicate" => {
            let idea = idea_id("idea")?;
            let keep = idea_id("keep")?;
            if idea == keep {
                return Err(bad("keep", "must name another idea than idea"));
            }
            draft.idea = Some(idea);
            draft.keep = Some(keep);
        }
        _ => {
            draft.target = Some(
                text("target")?
                    .filter(|t| ids::is_id(t, PROPOSAL_PREFIX) || ids::is_id(t, REVIEW_PREFIX))
                    .ok_or_else(|| bad("target", "must name a proposal or a review by its id"))?,
            );
        }
    }
    let reason = text("reason")?.unwrap_or_default();
    if reason.is_empty() || reason.chars().count() > REASON_CHARS || !input::one_line(&reason) {
        return Err(bad("reason", "must be 1 to 200 characters on one line"));
    }
    draft.reason = reason;
    if let Some(group) = text("group")? {
        if !is_group(&group) {
            return Err(bad("group", "must be 1 to 64 characters of a-z, 0-9 and -"));
        }
        draft.group = group;
    }
    if let Some(confidence) = text("confidence")? {
        if !matches!(confidence.as_str(), "high" | "medium" | "low") {
            return Err(bad("confidence", "must be high, medium or low"));
        }
        draft.confidence = confidence;
    }
    Ok(draft)
}

/// The records a proposal draft is about (D169, #3417), excluding the review itself.
fn draft_targets(draft: &Draft) -> Vec<RecordRef> {
    let mut targets = Vec::new();
    if let Some(idea) = &draft.idea {
        targets.push(RecordRef::new(IDEA, idea));
        if matches!(draft.decide.as_str(), "affirm" | "decline" | "reword")
            && let Some(version) = draft.version
        {
            targets.push(RecordRef::new(WORDING, wording_id(idea, version)));
        }
    }
    if let Some(keep) = &draft.keep {
        targets.push(RecordRef::new(IDEA, keep));
    }
    if let Some(target) = &draft.target {
        let kind = if ids::is_id(target, PROPOSAL_PREFIX) {
            PROPOSAL
        } else {
            REVIEW
        };
        targets.push(RecordRef::new(kind, target));
    }
    targets
}

/// The ideas and targets the checks read, each once, with their stored access sets.
#[derive(Default)]
struct Cache {
    ideas: BTreeMap<String, Option<Idea>>,
    wordings: BTreeMap<String, LaneRecord>,
    access: BTreeMap<RecordRef, Vec<String>>,
}

/// Share staging's bounded reads when confirming a large all-affirm part.
/// A missing idea or wording falls back to the ordinary digest read.
pub(super) fn prefetch_digest(
    cx: &Cx,
    call: &Call,
    items: &[Stored],
    ideas: &mut Ideas,
) -> Result<(), HostError> {
    if items.len() <= PREFETCH_MIN || items.iter().any(|item| item.proposal.decide != "affirm") {
        return Ok(());
    }
    let ids: BTreeSet<_> = items
        .iter()
        .filter_map(|item| item.proposal.idea.as_deref())
        .collect();
    let mut cache = Cache::default();
    cache.prefetch_live_ideas(cx, call, &ids)?;
    let loaded: Vec<_> = ids
        .into_iter()
        .filter(|id| cache.ideas.contains_key(*id))
        .collect();
    if !loaded.is_empty() {
        cache.prefetch_held_wordings(cx, call, &loaded)?;
        cache.seed_digest(ideas);
    }
    Ok(())
}

impl Cache {
    fn idea(&mut self, cx: &Cx, call: &Call, id: &str) -> Result<Option<Idea>, HostError> {
        if !self.ideas.contains_key(id) {
            let found = read_idea(cx, call, id)?;
            if let Some(stored) = &found {
                self.access
                    .insert(RecordRef::new(IDEA, id), stored.access.clone());
            }
            self.ideas
                .insert(id.to_owned(), found.map(|stored| stored.idea));
        }
        Ok(self.ideas[id].clone())
    }

    fn prefetch_live_ideas(
        &mut self,
        cx: &Cx,
        call: &Call,
        needed: &BTreeSet<&str>,
    ) -> Result<(), HostError> {
        let cap = (needed.len() as u64 * PREFETCH_RATIO).min(PREFETCH_MAX);
        let Some(live_total) =
            count(cx, call, IDEA, vec![key("/state", &["live"])], Vec::new()).ok()
        else {
            return Ok(());
        };
        if live_total == 0 || live_total > cap {
            return Ok(());
        }
        let found = find_all(cx, call, IDEA, vec![key("/state", &["live"])])?;
        for record in found {
            if !needed.contains(record.record.id.as_str()) {
                continue;
            }
            if let Some(idea) = Idea::parse(&record.record.body) {
                self.access.insert(
                    RecordRef::new(IDEA, &idea.id),
                    record.record.envelope.access,
                );
                self.ideas.insert(idea.id.clone(), Some(idea));
            }
        }
        Ok(())
    }

    fn prefetch_held_wordings(
        &mut self,
        cx: &Cx,
        call: &Call,
        ideas: &[&str],
    ) -> Result<(), HostError> {
        for chunk in ideas.chunks(MAX_KEY_VALUES) {
            let found = find_all(
                cx,
                call,
                WORDING,
                vec![key("/idea", chunk), key("/role", &["held"])],
            )?;
            for record in found {
                self.wordings.insert(record.record.id.clone(), record);
            }
        }
        Ok(())
    }

    fn wording(
        &mut self,
        cx: &Cx,
        call: &Call,
        id: &str,
    ) -> Result<Option<&LaneRecord>, HostError> {
        if !self.wordings.contains_key(id)
            && let Some(found) = read(cx, call, WORDING, id)?
        {
            self.wordings.insert(id.to_owned(), found);
        }
        Ok(self.wordings.get(id))
    }

    /// Reuse the ideas and held wordings already read during this call to compute the digest.
    /// `ideas-review-stage` never mutates ideas or wordings; if another caller mutates one
    /// concurrently, preview/apply recomputes the digest and fails closed with `CONFLICT`.
    fn seed_digest(&self, target: &mut Ideas) {
        for idea in self.ideas.values().flatten() {
            if let Some(held) = self.wordings.get(&idea.held_id()) {
                target.note(idea, held);
            }
        }
    }

    fn note_access(&mut self, target: RecordRef, access: Vec<String>) {
        self.access.entry(target).or_insert(access);
    }

    /// Minimal exact representative targets for a newly opened review (D169, #3417): greedily
    /// starts from the smallest non-`space` access set and keeps only targets whose meet strictly
    /// shrinks the running access set (stopping if empty, which falls back to the writer's
    /// principal). Fails closed rather than dropping targets if more than `MAX_ACCESS_REFS`
    /// strictly narrowing targets are required.
    fn review_targets(&self, drafts: &[Draft]) -> Result<Vec<RecordRef>, Outcome> {
        let mut private: Vec<(Vec<String>, RecordRef)> = Vec::new();
        let mut first_space: Option<RecordRef> = None;
        let mut seen = BTreeSet::new();
        for draft in drafts {
            for target in draft_targets(draft) {
                let Some(access) = self.access.get(&target) else {
                    continue;
                };
                if !seen.insert(access.clone()) {
                    continue;
                }
                if access.iter().any(|token| token == "space") {
                    if first_space.is_none() {
                        first_space = Some(target);
                    }
                } else {
                    private.push((access.clone(), target));
                }
            }
        }
        private.sort_by(|a, b| a.0.len().cmp(&b.0.len()).then_with(|| a.0.cmp(&b.0)));
        let mut iter = private.into_iter();
        let Some((mut running, first)) = iter.next() else {
            return Ok(first_space.into_iter().collect());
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
        if chosen.len() > MAX_ACCESS_REFS {
            return Err(fail::invalid(
                "proposals",
                "references more narrowing access sets than a single review can inherit",
            ));
        }
        Ok(chosen)
    }
}

/// Check a new proposal against the store (8.1's table); answers its `version`.
fn check(
    cx: &Cx,
    call: &Call,
    index: usize,
    draft: &Draft,
    cache: &mut Cache,
) -> Result<Option<u64>, Outcome> {
    let host = |error: HostError| fail::host(&error);
    let bad = |field: &str, rule: &str| fail::invalid_item("proposals", index, field, rule);
    let live = |cache: &mut Cache, field: &str, id: &str| -> Result<Idea, Outcome> {
        cache
            .idea(cx, call, id)
            .map_err(host)?
            .filter(|idea| idea.state == "live")
            .ok_or_else(|| bad(field, "must name a live idea you can read"))
    };
    match draft.decide.as_str() {
        "affirm" | "decline" | "reword" => {
            let idea = live(cache, "idea", draft.idea.as_deref().unwrap_or_default())?;
            if draft.version != Some(idea.held) {
                return Err(bad("version", "is not the idea's held wording"));
            }
            let held_id = idea.held_id();
            let held = cache
                .wording(cx, call, &held_id)
                .map_err(host)?
                .ok_or_else(|| bad("idea", "must name a live idea you can read"))?;
            let access = held.record.envelope.access.clone();
            let affirmed = held
                .label
                .as_ref()
                .is_some_and(|label| label.standing == Standing::Affirmed);
            let same_statement = draft.decide == "reword" && {
                let old = Wording::parse(&held.record.body)
                    .and_then(|wording| match_digest(&wording.statement));
                old.is_some() && old == draft.statement.as_deref().and_then(match_digest)
            };
            cache.note_access(RecordRef::new(WORDING, held_id), access);
            if draft.decide == "affirm" && affirmed {
                return Err(bad("version", "is affirmed already"));
            }
            if same_statement {
                return Err(bad("statement", "says the same as the held wording"));
            }
            Ok(draft.version)
        }
        "duplicate" => {
            let idea = live(cache, "idea", draft.idea.as_deref().unwrap_or_default())?;
            let keep = live(cache, "keep", draft.keep.as_deref().unwrap_or_default())?;
            let idea_access = cache
                .access
                .get(&RecordRef::new(IDEA, &idea.id))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let keep_access = cache
                .access
                .get(&RecordRef::new(IDEA, &keep.id))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if !access_admits_all(idea_access, keep_access) {
                return Err(bad(
                    "keep",
                    "cannot fold an idea into a keep idea with narrower access",
                ));
            }
            Ok(Some(idea.held))
        }
        _ => {
            let target = draft.target.as_deref().unwrap_or_default();
            let applied = if ids::is_id(target, PROPOSAL_PREFIX) {
                let found = read_proposal(cx, call, target).map_err(host)?;
                if let Some(stored) = &found {
                    cache.note_access(RecordRef::new(PROPOSAL, target), stored.access.clone());
                }
                found.is_some_and(|stored| stored.proposal.state == "applied")
            } else {
                let review = read_review(cx, call, target).map_err(host)?;
                if let Some(stored) = &review {
                    cache.note_access(RecordRef::new(REVIEW, target), stored.access.clone());
                }
                review.is_some()
                    && count(
                        cx,
                        call,
                        PROPOSAL,
                        vec![key("/review", &[target]), key("/state", &["applied"])],
                        Vec::new(),
                    )
                    .map_err(host)?
                        > 0
            };
            if !applied {
                return Err(bad(
                    "target",
                    "must name an applied proposal, or a review holding one",
                ));
            }
            Ok(None)
        }
    }
}

/// `ideas-review-stage`.
pub(crate) fn run(input: &Value, cx: &Cx, call: &Call) -> Result<Outcome, Outcome> {
    let pack = Pack::read(cx)?;
    let host = |error: HostError| fail::host(&error);
    let key_given = ids::check_key(input::string(input, "idempotencyKey")?)?;
    let named = input::string(input, "review")?;
    if let Some(named) = named
        && named != "new"
        && !ids::is_id(named, REVIEW_PREFIX)
    {
        return Err(fail::invalid("review", "must be a review's id, or new"));
    }
    let name = input::string(input, "name")?;
    if let Some(name) = name
        && (name.is_empty() || name.chars().count() > NAME_CHARS || !input::one_line(name))
    {
        return Err(fail::invalid(
            "name",
            "must be 1 to 64 characters on one line",
        ));
    }
    let Some(list) = input.get("proposals").and_then(Value::as_array) else {
        return Err(fail::invalid("proposals", "must be an array of proposals"));
    };
    if list.is_empty() || list.len() as u64 > pack.limits.stage_max {
        return Err(fail::invalid(
            "proposals",
            &format!("must hold 1 to {} proposals", pack.limits.stage_max),
        ));
    }

    // 1. Shape, and no idea or target twice in one call.
    let drafts = list
        .iter()
        .enumerate()
        .map(|(index, item)| shape(index, item, &pack))
        .collect::<Result<Vec<_>, _>>()?;
    let mut subjects = BTreeSet::new();
    for (index, draft) in drafts.iter().enumerate() {
        let field = if draft.idea.is_some() {
            "idea"
        } else {
            "target"
        };
        let subject = draft
            .idea
            .clone()
            .or(draft.target.clone())
            .unwrap_or_default();
        if !subjects.insert(subject) {
            return Err(fail::invalid_item(
                "proposals",
                index,
                field,
                "is named by an earlier proposal in this call",
            ));
        }
    }

    // Ids, and what a first call with the same key wrote.
    let mut pids = Vec::with_capacity(drafts.len());
    for (index, _) in drafts.iter().enumerate() {
        let hex = match key_given {
            Some(key) => ids::derived(call, key, index),
            None => ids::drawn(cx)?,
        };
        pids.push(format!("{PROPOSAL_PREFIX}{hex}"));
    }
    let existing_by_id: Option<BTreeMap<String, Stored>> =
        if key_given.is_some() && drafts.len() > 1 {
            let cap = (drafts.len() as u64 * PREFETCH_RATIO).min(PREFETCH_MAX);
            match count(cx, call, PROPOSAL, Vec::new(), Vec::new()).ok() {
                Some(0) => Some(BTreeMap::new()),
                Some(total) if drafts.len() > PREFETCH_MIN && total <= cap => {
                    let found = find_all(cx, call, PROPOSAL, Vec::new()).map_err(host)?;
                    (found.len() < READ_CAP).then(|| {
                        proposals(&found)
                            .into_iter()
                            .map(|stored| (stored.proposal.id.clone(), stored))
                            .collect()
                    })
                }
                _ => None,
            }
        } else {
            None
        };
    let mut first: Vec<Option<Stored>> = Vec::with_capacity(drafts.len());
    for (index, draft) in drafts.iter().enumerate() {
        let found = match (key_given, &existing_by_id) {
            (Some(_), Some(by_id)) => by_id.get(&pids[index]).cloned(),
            (Some(_), None) => read_proposal(cx, call, &pids[index]).map_err(host)?,
            (None, _) => None,
        };
        if let Some(found) = &found
            && !draft.same_as(&found.proposal)
        {
            return Err(fail::key_reused(index));
        }
        first.push(found);
    }
    let replayed = first.iter().any(Option::is_some);

    // 2. The review.
    let observed_at = now(cx)?;
    let existing = match first.iter().flatten().next() {
        Some(found) => Some(
            read_review(cx, call, &found.proposal.review)
                .map_err(host)?
                .ok_or_else(|| fail::review_not_found(Some(&found.proposal.review)))?,
        ),
        None => match named {
            Some("new") => None,
            Some(id) => Some(
                read_review(cx, call, id)
                    .map_err(host)?
                    .ok_or_else(|| fail::review_not_found(Some(id)))?,
            ),
            None => newest_open(cx, call).map_err(host)?,
        },
    };
    let review_id = match &existing {
        Some(stored) => stored.review.id.clone(),
        None => match key_given {
            Some(key) => format!("{REVIEW_PREFIX}{}", ids::derived_tag(call, key, "review")),
            None => format!("{REVIEW_PREFIX}{}", ids::drawn(cx)?),
        },
    };

    // 1, against the store, for the proposals not written yet; and 3, what each replaces.
    let mut cache = Cache::default();
    if drafts.len() > 1 {
        let mut wording_ideas = BTreeSet::new();
        for (index, draft) in drafts.iter().enumerate() {
            if first[index].is_some() {
                continue;
            }
            if let Some(idea) = draft.idea.as_deref() {
                wording_ideas.insert(idea);
            }
            if let Some(keep) = draft.keep.as_deref() {
                wording_ideas.insert(keep);
            }
        }
        if wording_ideas.len() > 1 {
            if wording_ideas.len() > PREFETCH_MIN {
                cache
                    .prefetch_live_ideas(cx, call, &wording_ideas)
                    .map_err(host)?;
            }
            let ideas: Vec<&str> = wording_ideas.into_iter().collect();
            cache
                .prefetch_held_wordings(cx, call, &ideas)
                .map_err(host)?;
        }
    }
    let staged_now = match &existing {
        Some(_) => in_review(cx, call, &review_id, &["staged"]).map_err(host)?,
        None => Vec::new(),
    };
    // Keep an interrupted group independently confirmable. Other groups
    // can still be staged and confirmed by name.
    if drafts.iter().enumerate().any(|(i, draft)| {
        first[i].is_none()
            && draft.decide != "affirm"
            && staged_now
                .iter()
                .any(|row| row.plan.is_some() && row.proposal.group == draft.group)
    }) {
        return Err(fail::unfinished_group());
    }
    let mut versions = Vec::with_capacity(drafts.len());
    let mut replaces: Vec<Vec<Stored>> = Vec::with_capacity(drafts.len());
    let mut staged_by_idea: Option<BTreeMap<String, Vec<Stored>>> = None;
    for (index, draft) in drafts.iter().enumerate() {
        let version = match &first[index] {
            Some(found) => found.proposal.version,
            None => check(cx, call, index, draft, &mut cache)?,
        };
        versions.push(version);
        let mut replaced = Vec::new();
        match &draft.idea {
            Some(idea) => {
                let by_idea = match &mut staged_by_idea {
                    Some(map) => map,
                    None => {
                        let ideas: Vec<&str> = drafts[index..]
                            .iter()
                            .filter_map(|d| d.idea.as_deref())
                            .collect();
                        staged_by_idea.insert(staged_on_many(cx, call, &ideas).map_err(host)?)
                    }
                };
                if let Some(others) = by_idea.get(idea.as_str()) {
                    for other in others {
                        if other.proposal.id == pids[index] {
                            continue;
                        }
                        if other.proposal.review != review_id {
                            if first[index].is_none() {
                                return Err(fail::staged_elsewhere(index, &other.proposal.review));
                            }
                            continue;
                        }
                        replaced.push(other.clone());
                    }
                }
            }
            None => replaced.extend(
                staged_now
                    .iter()
                    .filter(|other| {
                        other.proposal.decide == "undo"
                            && other.proposal.target == draft.target
                            && other.proposal.id != pids[index]
                    })
                    .cloned(),
            ),
        }
        if replaced.iter().any(|s| s.plan.is_some()) {
            if first[index].is_none() {
                return Err(fail::unfinished_group());
            }
            replaced.retain(|row| row.plan.is_none());
        }
        replaces.push(replaced);
    }

    // 4. The caps, after the call.
    let leaving: BTreeSet<&str> = replaces
        .iter()
        .flatten()
        .map(|stored| stored.proposal.id.as_str())
        .collect();
    let mut groups: BTreeMap<String, u64> = BTreeMap::new();
    let mut total = 0u64;
    for stored in &staged_now {
        if !leaving.contains(stored.proposal.id.as_str()) && !pids.contains(&stored.proposal.id) {
            *groups.entry(stored.proposal.group.clone()).or_default() += 1;
            total += 1;
        }
    }
    for (index, draft) in drafts.iter().enumerate() {
        let staying = first[index]
            .as_ref()
            .is_none_or(|found| found.proposal.state == "staged");
        if staying {
            *groups.entry(draft.group.clone()).or_default() += 1;
            total += 1;
        }
    }
    if total > pack.limits.review_max {
        return Err(fail::review_full(pack.limits.review_max, None));
    }
    if let Some((group, _)) = groups.iter().find(|(_, n)| **n > pack.limits.part_max) {
        return Err(fail::review_full(pack.limits.part_max, Some(group)));
    }

    // 5. The writes: the review, each proposal, then what it replaces, committed in batches of
    //    at most `HOST_PUTS_MAX` through `record_put_many`.
    enum Write {
        Review,
        Proposal(usize),
    }
    let reopens = first.iter().any(Option::is_none)
        && existing
            .as_ref()
            .is_some_and(|stored| stored.review.state != "open");
    if reopens {
        set_review_state(cx, call, &review_id, "open", &observed_at).map_err(host)?;
    }
    let mut puts: Vec<RecordPut> = Vec::new();
    let mut writes: Vec<Write> = Vec::new();
    if existing.is_none() {
        let review = Review {
            id: review_id.clone(),
            state: "open".to_owned(),
            by: call.principal.clone(),
            opened_at: observed_at.clone(),
            name: name.map(str::to_owned),
        };
        let review_targets = cache.review_targets(&drafts)?;
        puts.push(
            RecordPut::new(
                REVIEW,
                review_id.clone(),
                review.to_json(),
                envelope(&call.space, &observed_at, Origin::AgentInferred),
                Expect::Absent,
            )
            .with_options(RecordPutOptions::default().with_inherit_access_from(review_targets)),
        );
        writes.push(Write::Review);
    }
    let mut added = 0u64;
    let mut replaced_ids = Vec::new();
    let mut flagged = 0usize;
    let mut staged_ok: Vec<bool> = first
        .iter()
        .map(|found| {
            found
                .as_ref()
                .is_some_and(|stored| stored.proposal.state == "staged")
        })
        .collect();
    for (index, draft) in drafts.iter().enumerate() {
        if first[index].is_some() {
            continue;
        }
        let proposal = Proposal {
            id: pids[index].clone(),
            review: review_id.clone(),
            idea: draft.idea.clone(),
            decide: draft.decide.clone(),
            version: versions[index],
            statement: draft.statement.clone(),
            keep: draft.keep.clone(),
            target: draft.target.clone(),
            reason: draft.reason.clone(),
            group: draft.group.clone(),
            confidence: draft.confidence.clone(),
            flags: scan(
                &[Some(draft.reason.as_str()), draft.statement.as_deref()]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>(),
            ),
            staged_at: observed_at.clone(),
            decided_at: None,
            state: "staged".to_owned(),
            decided: None,
            effect: None,
            skipped_for: None,
        };
        if !proposal.flags.is_empty() {
            flagged += 1;
        }
        let mut targets = vec![RecordRef::new(REVIEW, &review_id)];
        targets.extend(draft_targets(draft));
        let body = proposal.to_json();
        puts.push(
            RecordPut::new(
                PROPOSAL,
                proposal.id,
                body,
                envelope(&call.space, &observed_at, Origin::AgentInferred),
                Expect::Absent,
            )
            .with_options(RecordPutOptions::default().with_inherit_access_from(targets)),
        );
        writes.push(Write::Proposal(index));
    }
    let batch_max = HOST_PUTS_MAX as usize;
    let mut first_error: Option<HostError> = None;
    let mut puts_iter = puts.into_iter();
    let mut writes_iter = writes.into_iter();
    while puts_iter.len() > 0 && first_error.is_none() {
        let chunk_puts: Vec<RecordPut> = puts_iter.by_ref().take(batch_max).collect();
        let chunk_writes: Vec<Write> = writes_iter.by_ref().take(batch_max).collect();
        let results = match put_chunk(cx, call, chunk_puts, chunk_writes) {
            Ok(results) => results,
            Err(error) => {
                first_error = Some(error);
                break;
            }
        };
        for (result, write) in results {
            match (result, write) {
                (Ok(_), Write::Review) | (Err(HostError::Conflict { .. }), Write::Review) => {}
                (Ok(_), Write::Proposal(index)) => {
                    added += 1;
                    staged_ok[index] = true;
                }
                (Err(HostError::Conflict { .. }), Write::Proposal(index)) => {
                    staged_ok[index] = true;
                }
                (Err(error), _) => {
                    first_error.get_or_insert(error);
                }
            }
        }
    }
    // Opened before the writes, so that no proposal is ever staged in a closed review.
    if reopens
        && added == 0
        && let Err(error) = close_if_empty(cx, call, &review_id, &observed_at)
    {
        first_error.get_or_insert(error);
    }
    let mut unstage_puts: Vec<RecordPut> = Vec::new();
    let mut unstage_ids: Vec<String> = Vec::new();
    for (index, ok) in staged_ok.iter().enumerate() {
        if !ok {
            continue;
        }
        for old in &replaces[index] {
            let mut proposal = old.proposal.clone();
            if proposal.state != "staged" {
                continue;
            }
            proposal.state = "unstaged".to_owned();
            proposal.decided_at = Some(observed_at.clone());
            let body = proposal.to_json();
            unstage_ids.push(proposal.id.clone());
            unstage_puts.push(RecordPut::new(
                PROPOSAL,
                proposal.id,
                body,
                envelope(&call.space, &observed_at, Origin::AgentInferred),
                Expect::Hash(old.hash.clone()),
            ));
        }
    }
    let mut unstage_puts_iter = unstage_puts.into_iter();
    let mut unstage_ids_iter = unstage_ids.into_iter();
    while unstage_puts_iter.len() > 0 {
        let chunk_puts: Vec<RecordPut> = unstage_puts_iter.by_ref().take(batch_max).collect();
        let chunk_ids: Vec<String> = unstage_ids_iter.by_ref().take(batch_max).collect();
        let chunk_results = match put_chunk(cx, call, chunk_puts, chunk_ids) {
            Ok(results) => results,
            Err(error) => return Err(host(first_error.unwrap_or(error))),
        };
        for (result, id) in chunk_results {
            match result {
                Ok(_) => replaced_ids.push(id),
                // Changed since it was read: no longer staged, or unstaged by another call.
                Err(HostError::Conflict { .. }) => {}
                Err(error) => return Err(host(first_error.unwrap_or(error))),
            }
        }
    }
    if let Some(error) = first_error {
        return Err(host(error));
    }

    // The answer: the review as it now stands.
    let staged = in_review(cx, call, &review_id, &["staged"]).map_err(host)?;
    let counts = by_decide(staged.iter().map(|s| s.proposal.decide.as_str()));
    let staged_count = staged.len();
    let mut missing_ideas = BTreeSet::new();
    for stored in &staged {
        for id in [
            stored.proposal.idea.as_deref(),
            stored.proposal.keep.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if !cache.ideas.contains_key(id) {
                missing_ideas.insert(id);
            }
        }
    }
    if missing_ideas.len() > PREFETCH_MIN {
        cache
            .prefetch_live_ideas(cx, call, &missing_ideas)
            .map_err(host)?;
    }
    let missing_wordings: Vec<&str> = staged
        .iter()
        .flat_map(|stored| {
            [
                stored.proposal.idea.as_deref(),
                stored.proposal.keep.as_deref(),
            ]
        })
        .flatten()
        .filter(|id| {
            cache
                .ideas
                .get(*id)
                .and_then(Option::as_ref)
                .is_some_and(|idea| !cache.wordings.contains_key(&idea.held_id()))
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if missing_wordings.len() > 1 {
        cache
            .prefetch_held_wordings(cx, call, &missing_wordings)
            .map_err(host)?;
    }
    let parts = split(staged);
    let mut digest_ideas = Ideas::of(&pack.limits);
    cache.seed_digest(&mut digest_ideas);
    let (listed_parts, whole) = listed(cx, call, &parts, false, &mut digest_ideas).map_err(host)?;
    cx.log(
        Level::Info,
        &format!(
            "ideas-review-stage: review {review_id}, {added} added, {} replaced, {staged_count} staged, replayed {replayed}",
            replaced_ids.len()
        ),
    );
    let pending = pending(cx, call).map_err(host)?;
    let outcome = success(json!({
        "review": review_id,
        "staged": staged_count,
        "added": added,
        "proposals": pids,
        "replaced": replaced_ids,
        "replayed": replayed,
        "parts": listed_parts,
        "digest": whole,
        "counts": counts,
        "pending": pending,
    }));
    Ok(if flagged > 0 {
        outcome.with_warning_details(
            "CONTENT_FLAGGED",
            &format!("{flagged} staged proposal(s) matched the instruction or hidden-text scan"),
            json!({ "count": flagged }),
        )
    } else {
        outcome
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn affirm_draft(idea: &str) -> Draft {
        Draft {
            decide: "affirm".to_owned(),
            idea: Some(idea.to_owned()),
            version: Some(1),
            statement: None,
            keep: None,
            target: None,
            group: "garden".to_owned(),
            reason: "reason".to_owned(),
            confidence: "medium".to_owned(),
        }
    }

    #[test]
    fn review_targets_meets_more_than_16_distinct_access_sets() {
        let mut cache = Cache::default();
        let mut drafts = Vec::new();
        // 16 distinct sets that all share `group:shared`.
        for i in 0..16 {
            let id = format!("ida-{i:02}");
            cache.note_access(
                RecordRef::new(IDEA, &id),
                vec!["group:shared".to_owned(), format!("group:extra-{i:02}")],
            );
            drafts.push(affirm_draft(&id));
        }
        // A 17th distinct set that excludes `group:shared`.
        cache.note_access(
            RecordRef::new(IDEA, "ida-16"),
            vec!["principal:human:ada".to_owned()],
        );
        drafts.push(affirm_draft("ida-16"));

        let chosen = cache
            .review_targets(&drafts)
            .expect("minimal narrowing subset");
        assert!(chosen.len() <= MAX_ACCESS_REFS, "{chosen:?}");
        // Meeting the chosen targets must exclude `group:shared` (empty meet -> writer-only).
        let mut meet = cache.access[&chosen[0]].clone();
        for target in &chosen[1..] {
            meet = umbel_store::meet_access(&meet, &cache.access[target]);
        }
        assert!(
            !meet.iter().any(|t| t == "group:shared"),
            "17th distinct target must narrow the meet: chosen={chosen:?} meet={meet:?}"
        );
    }

    #[test]
    fn draft_targets_include_held_wording_for_affirm_decline_and_reword() {
        for decide in ["affirm", "decline", "reword"] {
            let mut draft = affirm_draft("ida-01");
            draft.decide = decide.to_owned();
            draft.version = Some(2);
            let targets = draft_targets(&draft);
            assert!(
                targets.contains(&RecordRef::new(WORDING, "ida-01.2")),
                "{decide} must include held wording target: {targets:?}"
            );
        }
    }
}
