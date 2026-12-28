//! Undo (specification, section 8.7). An `undo` names a proposal, or a review whose applied
//! proposals are undone in reverse order. Each is restored from its `effect`, and becomes
//! `undone`; one whose subject moved since (the idea's held `n`, role or state is not what the
//! effect left) is left as it is. An undo of an undo applies again each proposal it undid.
//!
//! A re-affirmation here is only what an effect says was withdrawn, or an affirm or a reword
//! applied again: a new decision row, at the undo's assurance.

use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError};
use umbel_store::Origin;
use umbel_store::lane::Decision;

use super::apply::{self, Applied, apply_one, decide};
use super::receipts::{Change, Receipt, conflict};
use super::{
    Proposal, Stored, in_review, rank, read_proposal, set_role, update_idea, write_proposal,
};
use crate::records::{PROPOSAL_PREFIX, read_idea, wording_id};
use crate::{Call, ids};
use serde::{Deserialize, Serialize};

/// The ordered tree is frozen once. The ordinal counts primitive changes
/// in execution order, including folds replayed by an undo of an undo.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct Step {
    id: String,
    hash: String,
    pub ordinal: u64,
    pub eligible: bool,
    pub affirmed: bool,
    pub next: u64,

    pub roles: Vec<(u64, String)>,
    keep: Option<String>,
    children: Vec<Step>,
}

impl Step {
    /// Reservations alone have no effect on an idea. A new confirmation may
    /// still pull that item or supply a different proof.
    pub(super) fn started(
        &self,
        cx: &Cx,
        call: &Call,
        p: &Proposal,
        owner: &str,
    ) -> Result<bool, HostError> {
        if p.decide == "undo" {
            for step in &self.children {
                if let Some(row) = read_proposal(cx, call, &step.id)?
                    && (row
                        .proposal
                        .effect
                        .as_ref()
                        .is_some_and(|e| e["completedBy"] == owner)
                        || (row.hash.as_str() == step.hash
                            && step.started(cx, call, &row.proposal, owner)?))
                {
                    return Ok(true);
                }
            }
            return Ok(false);
        }
        let Some(id) = &p.idea else { return Ok(false) };
        let Some(stored) = read_idea(cx, call, id)? else {
            return Ok(false);
        };
        let idea = stored.idea;
        if let Some((by, _)) = &idea.transfer
            && by == owner
        {
            return Ok(true);
        }
        if !self.eligible {
            return Ok(false);
        }
        let reverse = p.state == "applied";
        // An eligible fold was folded at confirmation. A live source with
        // lost ownership still needs restore's receipt check, even if pulled.
        if reverse && p.decide == "duplicate" && idea.state == "live" && idea.transfer.is_none() {
            return Ok(true);
        }
        let held = idea.held_id();
        if p.decide == "reword" && reverse {
            // Compare the wording this undo withdraws. The restored wording
            // can itself be affirmed, hiding the change in held standing.
            let effect = p.effect.as_ref().ok_or_else(conflict)?;
            let to = effect["to"].as_u64().ok_or_else(conflict)?;
            return Ok(effect["from"] == idea.held
                || apply::affirmed(cx, call, &wording_id(id, to))? == Some(false));
        }
        if p.decide == "reword" && !reverse {
            return Ok(crate::records::read(
                cx,
                call,
                crate::records::WORDING,
                &wording_id(id, self.next),
            )?
            .is_some_and(|new| {
                new.record.body["proposal"] == p.id
                    && new
                        .label
                        .is_some_and(|l| l.standing == umbel_store::lane::Standing::Affirmed)
            }));
        }
        if p.decide == "decline"
            && let Some(row) = crate::records::read(cx, call, crate::records::WORDING, &held)?
            && (row.record.body["role"] == "declined") != reverse
        {
            return Ok(true);
        }
        Ok(apply::affirmed(cx, call, &held)?.is_some_and(|now| now != self.affirmed))
    }

    /// Withdraw the wording a reword wrote and never affirmed, and move the idea's count past it
    /// so that the next reword has a free number.
    pub(super) fn discard(&self, cx: &Cx, call: &Call, at: &str) -> Result<(), HostError> {
        for step in &self.children {
            step.discard(cx, call, at)?;
        }
        let Some(p) = read_proposal(cx, call, &self.id)?.map(|row| row.proposal) else {
            return Ok(());
        };
        let Some(id) = p.idea.as_deref().filter(|_| p.decide == "reword") else {
            return Ok(());
        };
        let new = wording_id(id, self.next);
        let Some(row) = crate::records::read(cx, call, crate::records::WORDING, &new)? else {
            return Ok(());
        };
        if row.record.body["proposal"] != p.id
            || row
                .label
                .is_some_and(|l| l.standing == umbel_store::lane::Standing::Affirmed)
        {
            return Ok(());
        }
        // Only an earlier version left one held beside the idea's own. Any other role is not
        // this reword's to change: the wording is withdrawn already, or was decided since.
        if row.record.body["role"] == "held"
            && read_idea(cx, call, id)?.is_some_and(|stored| stored.idea.held < self.next)
        {
            set_role(cx, call, &new, "withdrawn", at)?;
        }
        update_idea(cx, call, id, at, |idea| {
            idea.wordings = idea.wordings.max(self.next);
            true
        })?;
        Ok(())
    }

    pub(super) fn keeps(&self, keys: &mut std::collections::BTreeSet<String>) {
        if let Some(k) = &self.keep {
            keys.insert(k.clone());
        }
        for member in &self.children {
            member.keeps(keys);
        }
    }

    pub(super) fn freeze(
        cx: &Cx,
        call: &Call,
        row: &Stored,
        reverse: bool,
        index: &mut u64,
        depth: usize,
        confirmed: Option<&[Stored]>,
    ) -> Result<Self, HostError> {
        if depth > 32 {
            return Err(conflict());
        }
        *index += 1;
        let p = &row.proposal;
        let mut step = Self {
            id: p.id.clone(),
            hash: row.hash.as_str().into(),
            ordinal: *index,
            ..Self::default()
        };
        if p.decide == "undo" {
            let members = if reverse {
                let mut rows = Vec::new();
                if let Some(ids) = p.effect.as_ref().and_then(|v| v["undid"].as_array()) {
                    for id in ids.iter().rev().filter_map(Value::as_str) {
                        if let Some(member) = read_proposal(cx, call, id)?
                            && member.proposal.state == "undone"
                        {
                            rows.push(member);
                        }
                    }
                }
                rows
            } else {
                members(cx, call, p, confirmed)?
            };
            for member in members {
                step.children.push(Self::freeze(
                    cx,
                    call,
                    &member,
                    !reverse,
                    index,
                    depth + 1,
                    None,
                )?);
            }
        } else if let Some(id) = p.idea.as_deref()
            && let Some(stored) = read_idea(cx, call, id)?
        {
            let idea = stored.idea;
            step.affirmed = apply::affirmed(cx, call, &idea.held_id())? == Some(true);
            step.next = idea.wordings + 1;
            step.eligible = if reverse {
                let effect = p.effect.as_ref().unwrap_or(&Value::Null);
                match p.decide.as_str() {
                    "duplicate" => idea.state == "folded" && idea.into == p.keep,
                    "reword" => idea.state == "live" && effect["to"] == idea.held,
                    "decline" => idea.state == "declined" && effect["wording"] == idea.held_id(),
                    "affirm" => idea.state == "live" && effect["wording"] == idea.held_id(),
                    _ => false,
                }
            } else {
                idea.state == "live" && Some(idea.held) == p.version
            };
            if p.decide == "duplicate" && step.eligible {
                step.keep = p.keep.clone();
                if !reverse {
                    step.roles = apply::roles(cx, call, id)?;
                }
            }
        }
        Ok(step)
    }
}

fn members(
    cx: &Cx,
    call: &Call,
    p: &Proposal,
    confirmed: Option<&[Stored]>,
) -> Result<Vec<Stored>, HostError> {
    let target = p.target.as_deref().unwrap_or_default();
    let mut members: Vec<Stored> = if let Some(rows) = confirmed {
        rows.to_vec()
    } else if ids::is_id(target, PROPOSAL_PREFIX) {
        match read_proposal(cx, call, target)? {
            Some(found) if found.proposal.state == "applied" => vec![found],
            _ => return Ok(Vec::new()),
        }
    } else {
        in_review(cx, call, target, &["applied"])?
            .into_iter()
            .filter(|stored| stored.proposal.id != p.id)
            .collect()
    };
    // Reverse order: the review's order (8.3), backwards.
    members.sort_by(|a, b| {
        (
            &a.proposal.group,
            rank(&a.proposal.decide),
            a.proposal.subject(),
        )
            .cmp(&(
                &b.proposal.group,
                rank(&b.proposal.decide),
                b.proposal.subject(),
            ))
    });
    members.reverse();
    Ok(members)
}

pub(super) fn execute(
    receipt: &Receipt<'_>,
    step: &Step,
    level: &str,
    reverse: bool,
) -> Result<Applied, HostError> {
    let (cx, call, at) = (receipt.cx, receipt.call, receipt.at);
    let mut undid = Vec::new();
    let mut unchanged = Vec::new();
    for child in &step.children {
        let Some(member) = read_proposal(cx, call, &child.id)? else {
            return Err(conflict());
        };
        let mut p = member.proposal.clone();
        let end = if reverse { "applied" } else { "undone" };
        if p.state == end
            && p.effect
                .as_ref()
                .is_some_and(|e| e["completedBy"] == receipt.owner)
        {
            undid.push(p.id);
            continue;
        }
        if member.hash.as_str() != child.hash {
            child.discard(cx, call, at)?;
            unchanged.push(p.id);
            continue;
        }
        let changed = if p.decide == "undo" {
            match execute(receipt, child, level, !reverse)? {
                Ok(effect) => {
                    if !reverse {
                        p.effect = Some(effect);
                    }
                    true
                }
                Err(_) => false,
            }
        } else if reverse {
            match apply_one(receipt, &p, child)? {
                Ok(effect) => {
                    p.effect = Some(effect);
                    true
                }
                Err("already") => true,
                Err(_) => false,
            }
        } else {
            child.eligible && restore(receipt, &p, child)?
        };
        if !changed {
            child.discard(cx, call, at)?;
            unchanged.push(p.id);
            continue;
        }
        p.state = end.into();
        p.decided_at = Some(at.to_owned());
        p.decided = Some(noted(
            &p.decided,
            if reverse { "again" } else { "undone" },
            level,
            call,
        ));
        if let Some(effect) = &mut p.effect {
            effect["completedBy"] = json!(receipt.owner);
        }
        write_proposal(cx, call, &member, &p, Origin::UserStated, at)?;
        undid.push(p.id);
    }
    if undid.is_empty() {
        return Ok(Err("target-changed"));
    }
    Ok(Ok(json!({"undid":undid,"unchanged":unchanged})))
}

/// `decided` with `{ level, by }` of a later decision under `name`: the first decision's level
/// is kept beside it.
fn noted(decided: &Option<Value>, name: &str, level: &str, call: &Call) -> Value {
    let mut decided = decided.clone().unwrap_or_else(|| json!({}));
    if let Some(map) = decided.as_object_mut() {
        map.insert(
            name.to_owned(),
            json!({ "level": level, "by": call.principal }),
        );
    }
    decided
}

fn text<'a>(effect: &'a Value, name: &str) -> Option<&'a str> {
    effect.get(name).and_then(Value::as_str)
}

fn flag(effect: &Value, name: &str) -> bool {
    effect.get(name).and_then(Value::as_bool).unwrap_or(false)
}

/// Restore what one applied proposal did, from its effect; false when its subject moved.
fn restore(receipt: &Receipt<'_>, p: &Proposal, step: &Step) -> Result<bool, HostError> {
    let (cx, call, at) = (receipt.cx, receipt.call, receipt.at);
    let Some(effect) = p.effect.clone() else {
        return Ok(false);
    };

    let id = p.idea.as_deref().unwrap_or_default();
    let Some(idea) = read_idea(cx, call, id)?.map(|stored| stored.idea) else {
        return Ok(false);
    };
    match p.decide.as_str() {
        "affirm" => {
            let Some(wording) = text(&effect, "wording") else {
                return Ok(false);
            };
            if idea.state != "live" || idea.held_id() != wording {
                return Ok(false);
            }
            transition(cx, call, wording, Decision::Withdraw)?;
        }
        "decline" => {
            let Some(wording) = text(&effect, "wording") else {
                return Ok(false);
            };
            if !matches!(idea.state.as_str(), "declined" | "live") || idea.held_id() != wording {
                return Ok(false);
            }
            set_role(cx, call, wording, "held", at)?;
            update_idea(cx, call, id, at, |idea| {
                idea.state = "live".to_owned();
                true
            })?;
            if flag(&effect, "withdrew") {
                transition(cx, call, wording, Decision::Affirm)?;
            }
        }
        "reword" => {
            let (Some(from), Some(to)) = (
                effect.get("from").and_then(Value::as_u64),
                effect.get("to").and_then(Value::as_u64),
            ) else {
                return Ok(false);
            };
            if idea.state != "live" || (idea.held != to && idea.held != from) {
                return Ok(false);
            }
            let new = wording_id(id, to);
            transition(cx, call, &new, Decision::Withdraw)?;
            set_role(cx, call, &new, "withdrawn", at)?;
            set_role(cx, call, &wording_id(id, from), "held", at)?;
            update_idea(cx, call, id, at, |idea| {
                idea.held = from;
                true
            })?;
        }
        "duplicate" => {
            let keep = text(&effect, "keep").unwrap_or_default().to_owned();
            if idea.state != "live"
                && (idea.state != "folded" || idea.into.as_deref() != Some(keep.as_str()))
            {
                return Ok(false);
            }
            if receipt.covered(&keep, step.ordinal)? {
                return Ok(true);
            }
            // The source and the receipt protect different races. Only the
            // undo that restored this particular fold may debit the keep.
            let expected = text(&effect, "foldedBy");
            let Some(restored) = update_idea(cx, call, id, at, |source| {
                if source.state != "folded"
                    || source.into.as_deref() != Some(&keep)
                    || source.transfer.as_ref().map(|t| t.0.as_str()) != expected
                {
                    return false;
                }
                source.state = "live".into();
                source.into = None;
                source.transfer = Some((receipt.owner.into(), 0));
                true
            })?
            else {
                return Ok(false);
            };
            // A legacy writer can discard the transfer on a restored source.
            // Without it there is no safe way to attribute the missing debit.
            if restored.state == "live" && restored.transfer.is_none() {
                return Err(conflict());
            }
            if restored.state != "live"
                || !restored
                    .transfer
                    .is_some_and(|(owner, _)| owner == receipt.owner)
            {
                return Ok(false);
            }
            let roles = effect
                .get("roles")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for pair in &roles {
                if let (Some(n), Some(role)) = (
                    pair.get(0).and_then(Value::as_u64),
                    pair.get(1).and_then(Value::as_str),
                ) {
                    set_role(cx, call, &wording_id(id, n), role, at)?;
                }
            }
            let sightings = effect.get("sightings").and_then(Value::as_u64).unwrap_or(0);

            if flag(&effect, "withdrew") {
                transition(cx, call, &idea.held_id(), Decision::Affirm)?;
            }
            receipt.change(&keep, Change::Subtract(step.ordinal, sightings))?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

fn transition(cx: &Cx, call: &Call, id: &str, decision: Decision) -> Result<(), HostError> {
    if apply::affirmed(cx, call, id)?.ok_or_else(conflict)? != matches!(decision, Decision::Affirm)
    {
        decide(cx, call, id, decision)?;
    }
    Ok(())
}
