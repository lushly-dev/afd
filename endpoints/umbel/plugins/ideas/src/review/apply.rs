//! `ideas-review-apply` (specification, sections 8.5 and 8.6): a part of a review, applied after
//! the person confirmed it. The host's gate ran before the handler: the person confirmed this
//! command with this input, on the page or at a terminal.
//!
//! 1. The part's digest is recomputed; another one is `CONFLICT`.
//! 2. What the person pulled out on the page is read from `CallContext.person_decision`.
//! 3. Each proposal in 8.3's order is pulled, skipped (8.6) or applied, and marked in turn.
//! 4. The review is closed when nothing in it is staged.
//!
//! **What the handler may affirm** (records host specification, 6.1): only the wordings the
//! part's `affirm` proposals name, the wordings its `reword` proposals write, and in an undo only
//! what 8.7 restores. `record_decide` is called nowhere else in the plugin but the import.
//!
//! Apply is not one transaction: the store has none across records. A failure part way stops the
//! call with the host's code; what was applied stays applied, marked, and can be undone.

use std::collections::BTreeSet;

use super::{
    receipts::{Change, Receipt},
    undo::Step,
};
use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError, Level, Outcome, success};
use umbel_store::Origin;
use umbel_store::lane::{Decision, RecordRef, Standing};

use super::parts::confirmed;
use super::preview::decision_input;
use super::{Proposal, by_decide, close_if_empty, find_all, set_role, update_idea};
use crate::pack::Pack;
use crate::pending::{key, pending};
use crate::records::{
    IDEA, PROPOSAL, WORDING, Wording, access_admits_all, now, put_absent_about, read, read_idea,
    wording_id,
};
use crate::{Call, fail};

/// The most characters of a preview the command line shows (`src/cli/preview.rs`,
/// `MAX_PREVIEW_CHARS`), not counting line ends; `tests/review_apply.rs` holds the two equal.
pub(crate) const TERMINAL_PREVIEW_CHARS: usize = 6000;

/// How applying one proposal ended: its effect, or why it was skipped (8.6).
pub(super) type Applied = Result<Value, &'static str>;

/// Whether a wording reads affirmed to the caller.
pub(super) fn affirmed(cx: &Cx, call: &Call, id: &str) -> Result<Option<bool>, HostError> {
    Ok(read(cx, call, WORDING, id)?.map(|record| {
        record
            .label
            .as_ref()
            .is_some_and(|label| label.standing == Standing::Affirmed)
    }))
}

/// Affirm or withdraw a wording, through the host's gated service only.
pub(super) fn decide(cx: &Cx, call: &Call, id: &str, decision: Decision) -> Result<(), HostError> {
    cx.record_decide(&call.space, WORDING, id, decision)
        .map(drop)
}

/// Apply one proposal (8.5's table); its effect, for its undo, or why it was skipped.
pub(super) fn apply_one(
    receipt: &Receipt<'_>,
    p: &Proposal,
    step: &Step,
) -> Result<Applied, HostError> {
    let (cx, call, at) = (receipt.cx, receipt.call, receipt.at);
    let id = p.idea.as_deref().unwrap_or_default();
    let Some(stored) = read_idea(cx, call, id)? else {
        return Ok(Err("not-readable"));
    };
    let idea = &stored.idea;
    if !step.eligible {
        return Ok(Err("idea-changed"));
    }
    if p.decide == "reword" && idea.held == step.next && idea.state == "live" {
        let new = idea.held_id();
        if read(cx, call, WORDING, &new)?.is_some_and(|r| {
            r.record.body["proposal"] == p.id
                && r.record.body["statement"].as_str() == p.statement.as_deref()
        }) {
            return Ok(Ok(json!({"from":p.version,"to":step.next,"wording":new})));
        }
    }
    if Some(idea.held) != p.version
        || !(idea.state == "live"
            || p.decide == "decline" && idea.state == "declined"
            || p.decide == "duplicate" && idea.state == "folded" && idea.into == p.keep)
    {
        return Ok(Err("idea-changed"));
    }
    let held = idea.held_id();
    let Some(now) = affirmed(cx, call, &held)? else {
        return Ok(Err("not-readable"));
    };
    match p.decide.as_str() {
        "affirm" => {
            if step.affirmed {
                return Ok(Err("already"));
            }
            if !now {
                decide(cx, call, &held, Decision::Affirm)?;
            }
            Ok(Ok(json!({"wording":held})))
        }
        "decline" => {
            if step.affirmed && now {
                decide(cx, call, &held, Decision::Withdraw)?;
            }
            set_role(cx, call, &held, "declined", at)?;
            update_idea(cx, call, id, at, |idea| {
                idea.state = "declined".into();
                true
            })?;
            Ok(Ok(json!({"wording":held,"withdrew":step.affirmed})))
        }
        // The count is already there when leaving this proposal out stopped before its mark.
        "reword" if idea.wordings + 1 == step.next || idea.wordings == step.next => {
            reword(cx, call, p, idea, step.next, at)
        }
        "duplicate" => duplicate(receipt, p, &stored, step, now),
        _ => Ok(Err("idea-changed")),
    }
}

/// A new wording `n + 1` with the proposal's statement, held and affirmed; the old one
/// superseded. The wording affirmed is written from the proposal the person was shown (D160). It
/// is `withdrawn` until its decision is recorded, so that a call stopped before then leaves the
/// idea one held wording.
fn reword(
    cx: &Cx,
    call: &Call,
    p: &Proposal,
    idea: &crate::records::Idea,
    n: u64,
    at: &str,
) -> Result<Applied, HostError> {
    let Some(statement) = p.statement.clone() else {
        return Ok(Err("idea-changed"));
    };
    let old_id = idea.held_id();
    let Some(old) =
        read(cx, call, WORDING, &old_id)?.and_then(|record| Wording::parse(&record.record.body))
    else {
        return Ok(Err("not-readable"));
    };
    let new_id = wording_id(&idea.id, n);
    let wording = Wording {
        idea: idea.id.clone(),
        n,
        statement: statement.clone(),
        kind: old.kind,
        tags: old.tags,
        role: "withdrawn".to_owned(),
        said: "person".to_owned(),
        captured_at: at.to_owned(),
        offered: json!([]),
        proposal: Some(p.id.clone()),
    };
    let wrote = put_absent_about(
        cx,
        call,
        WORDING,
        &new_id,
        wording.to_json(),
        Origin::UserStated,
        at,
        vec![
            RecordRef::new(IDEA, &idea.id),
            RecordRef::new(WORDING, &old_id),
            RecordRef::new(PROPOSAL, &p.id),
        ],
    )?;
    if !wrote {
        // A run of this apply that stopped part way wrote it; anything else there is not the
        // wording the person was shown, and is never affirmed.
        let found = read(cx, call, WORDING, &new_id)?
            .and_then(|record| Wording::parse(&record.record.body));
        let ours = found.is_some_and(|found| {
            found.proposal.as_deref() == Some(p.id.as_str()) && found.statement == statement
        });
        if !ours {
            return Ok(Err("idea-changed"));
        }
    }
    if affirmed(cx, call, &new_id)? != Some(true) {
        decide(cx, call, &new_id, Decision::Affirm)?;
    }
    set_role(cx, call, &new_id, "held", at)?;
    set_role(cx, call, &old_id, "superseded", at)?;
    update_idea(cx, call, &idea.id, at, |idea| {
        idea.held = n;
        idea.wordings = idea.wordings.max(n);
        true
    })?;
    Ok(Ok(json!({ "from": idea.held, "to": n, "wording": new_id })))
}

/// Fold an idea into the one kept: its wordings `folded`, its state `folded`, `into` set, and
/// the kept idea's sightings gain its own.
fn duplicate(
    receipt: &Receipt<'_>,
    p: &Proposal,
    stored: &crate::records::StoredIdea,
    step: &Step,
    now: bool,
) -> Result<Applied, HostError> {
    let (cx, call, at) = (receipt.cx, receipt.call, receipt.at);
    let idea = &stored.idea;
    let keep = p.keep.as_deref().unwrap_or_default();
    let Some(kept) = read_idea(cx, call, keep)? else {
        return Ok(Err("not-readable"));
    };
    let resumed = idea.state == "folded"
        && idea
            .transfer
            .as_ref()
            .is_some_and(|(owner, _)| owner == receipt.owner);
    if idea.state == "folded" && !resumed {
        return Ok(Err("idea-changed"));
    }
    if !resumed
        && let Some((owner, _)) = &idea.transfer
        && !super::receipts::finished(cx, call, owner)?
    {
        return Ok(Err("idea-changed"));
    }
    if !resumed && kept.idea.state != "live" {
        return Ok(Err("keep-changed"));
    }
    if !access_admits_all(&stored.access, &kept.access) {
        return Ok(Err("keep-narrower"));
    }
    let roles = &step.roles;
    let was_affirmed = step.affirmed;
    if was_affirmed && now {
        decide(cx, call, &idea.held_id(), Decision::Withdraw)?;
    }
    // Claim this exact transfer and save the count at the actual fold,
    // including captures and earlier folds into this idea in the same part.
    let Some(folded) = update_idea(cx, call, &idea.id, at, |source| {
        if source.state != "live" || source.held != idea.held || source.transfer != idea.transfer {
            return false;
        }
        source.transfer = Some((receipt.owner.to_owned(), source.sightings));
        source.state = "folded".into();
        source.into = Some(keep.to_owned());
        true
    })?
    else {
        return Ok(Err("not-readable"));
    };
    let Some((owner, sightings)) = folded.transfer else {
        return Ok(Err("idea-changed"));
    };
    if owner != receipt.owner || folded.state != "folded" || folded.into != p.keep {
        return Ok(Err("idea-changed"));
    }
    for (n, role) in roles {
        if role != "folded" {
            set_role(cx, call, &wording_id(&idea.id, *n), "folded", at)?;
        }
    }
    receipt.change(keep, Change::Add(step.ordinal, sightings))?;
    Ok(Ok(json!({
        "foldedBy":receipt.owner,
        "roles": roles.iter().map(|(n, role)| json!([n, role])).collect::<Vec<_>>(),
        "withdrew": was_affirmed,
        "sightings": sightings,
        "keep": keep,
        "held": idea.held,
    })))
}

/// `ideas-review-apply`.
pub(crate) fn run(input: &Value, cx: &Cx, call: &Call) -> Result<Outcome, Outcome> {
    let host = |error: HostError| fail::host(&error);
    let context = cx.call();
    // The proof the host's decision service will ask for: a decision on the page, or a person
    // at a terminal. Without it nothing is written, not even what needs no decision row.
    let level = match &context.person_decision {
        Some(decision) => decision.level.clone(),
        None if context.person => "terminal".to_owned(),
        None => return Err(fail::not_decided_by_person()),
    };
    let excluded: BTreeSet<String> = context
        .person_decision
        .as_ref()
        .map(|decision| decision.excluded.iter().cloned().collect())
        .unwrap_or_default();
    let pack = Pack::read(cx)?;
    let (review, part, digest) = decision_input(input)?;
    let (items, ideas) = confirmed(cx, call, &review, &part, &digest, &pack.limits)?;
    if let Some(stray) = excluded
        .iter()
        .find(|id| !items.iter().any(|s| &s.proposal.id == *id))
    {
        cx.log(
            Level::Warn,
            &format!("ideas-review-apply: the decision pulled out {stray}, not of the part"),
        );
        return Err(fail::invalid(
            "excluded",
            "names a proposal that is not of the part the person confirmed",
        ));
    }
    // At a terminal the command line shows at most `TERMINAL_PREVIEW_CHARS` of the preview and
    // cuts the rest: a part longer than that was not all read, and is refused (C3-11).
    if context.person_decision.is_none() {
        let text = super::preview::text(cx, call, &review, &part, &items).map_err(host)?;
        let shown = text.chars().filter(|c| *c != '\n').count();
        if shown > TERMINAL_PREVIEW_CHARS {
            return Err(fail::preview_too_long(shown, TERMINAL_PREVIEW_CHARS));
        }
    }
    let at = now(cx)?;
    if items.is_empty() || items.iter().any(|s| s.plan.is_some()) {
        // Confirmation can refresh the digest of the remaining proposals.
        // Their plans still identify siblings marked before the interruption.
        for row in super::parts::completed(cx, call, &review, &part, |d| {
            d == digest
                || items
                    .iter()
                    .filter_map(|s| s.plan.as_ref())
                    .any(|p| p.matches(call, &part, d))
        })
        .map_err(host)?
        {
            let receipt = Receipt {
                cx,
                call,
                owner: &row.proposal.id,
                at: &at,
                hash: &row.hash,
            };
            if let Some(keys) = row
                .proposal
                .effect
                .as_ref()
                .and_then(|e| e["completion"]["keeps"].as_array())
            {
                for k in keys.iter().filter_map(Value::as_str) {
                    receipt.change(k, Change::Cleanup).map_err(host)?;
                }
            }
        }
    }
    let super::affirm::ResultSet {
        applied,
        pulled,
        skipped,
    } = super::affirm::Batch {
        cx,
        call,
        level: &level,
        at: &at,
        part: &part,
        digest: &digest,
        excluded: &excluded,
    }
    .run(items, &ideas)
    .map_err(host)?;
    close_if_empty(cx, call, &review, &at).map_err(host)?;
    cx.log(
        Level::Info,
        &format!(
            "ideas-review-apply: review {review}, {} applied, {} pulled, {} skipped, level {level}",
            applied.len(),
            pulled.len(),
            skipped.len()
        ),
    );
    let pending = pending(cx, call).map_err(host)?;
    Ok(success(json!({
        "review": review,
        "part": part,
        "applied": by_decide(applied.iter().map(String::as_str)),
        "pulled": pulled,
        "skipped": skipped,
        "level": level,
        "pending": pending,
    })))
}

pub(super) fn roles(cx: &Cx, call: &Call, id: &str) -> Result<Vec<(u64, String)>, HostError> {
    let mut roles: Vec<(u64, String)> = find_all(cx, call, WORDING, vec![key("/idea", &[id])])?
        .iter()
        .filter_map(|record| Wording::parse(&record.record.body))
        .filter(|wording| wording.idea == id)
        .map(|wording| (wording.n, wording.role))
        .collect();
    roles.sort();
    Ok(roles)
}
