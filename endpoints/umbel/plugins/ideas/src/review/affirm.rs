//! Plan and mark the part in batches of compare-and-set puts. The staged
//! effect is the recovery plan until the final mark replaces it with undo data.
//! Import strips effects and unstages proposals, so cannot manufacture a plan.
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError, RecordPut};
use umbel_store::lane::{Decision, Standing};
use umbel_store::{ContentHash, Expect, Origin, canonical_json};

use super::{Proposal, Stored, apply, parts::Ideas, read_proposal, stage::put_chunk};
use super::{
    receipts::{Change, Receipt},
    undo::{self, Step},
};
use crate::{
    Call,
    capture::HOST_PUTS_MAX,
    records::{PROPOSAL, WORDING, envelope, read, read_idea, wording_id},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Plan {
    digest: String,
    part: String,
    caller: String,
    level: String,
    at: String,
    pub(super) staged_by: Value,
    pub(super) original: ContentHash,
    subject: ContentHash,
    page: Value,
    before: Value,
    excluded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    step: Option<Step>,
    #[serde(default)]
    armed: bool,
}

fn subject(p: &Proposal) -> ContentHash {
    let mut body = p.to_json();
    body["effect"] = Value::Null;
    ContentHash::of(canonical_json(&body).as_bytes())
}

impl Plan {
    fn keeps(&self) -> BTreeSet<String> {
        let mut keys = BTreeSet::new();
        if let Some(step) = &self.step {
            step.keeps(&mut keys);
        }
        keys
    }

    pub(super) fn read(p: &Proposal) -> Option<Self> {
        if p.state != "staged" {
            return None;
        }
        serde_json::from_value(p.effect.as_ref()?.get("plan")?.clone()).ok()
    }

    pub(super) fn part(&self) -> &str {
        &self.part
    }

    pub(super) fn matches(&self, call: &Call, part: &str, digest: &str) -> bool {
        self.part == part && self.digest == digest && self.caller == call.principal
    }

    // Only a transition to affirmed on the same held wording can be ours.
    pub(super) fn accepts(&self, item: &Stored, ideas: &Ideas) -> bool {
        if self.step.is_some() {
            return self.page == ideas.page && subject(&item.proposal) == self.subject;
        }
        let Some(now) = item
            .proposal
            .idea
            .as_ref()
            .and_then(|id| ideas.seen.get(id))
        else {
            return false;
        };
        let mut expected = self.before.clone();
        if !self.excluded && now[3] == "affirmed" {
            expected[3] = json!("affirmed");
        }
        self.page == ideas.page && expected == *now && subject(&item.proposal) == self.subject
    }
}

#[derive(Default)]
pub(super) struct ResultSet {
    pub(super) applied: Vec<String>,
    pub(super) pulled: Vec<Value>,
    pub(super) skipped: Vec<Value>,
}

impl ResultSet {
    fn conflict(&mut self, p: &Proposal) {
        self.skipped
            .push(json!({"proposal":p.id,"reason":"proposal-changed"}));
    }
}

pub(super) struct Batch<'a> {
    pub(super) cx: &'a Cx,
    pub(super) call: &'a Call,
    pub(super) level: &'a str,
    pub(super) at: &'a str,
    pub(super) part: &'a str,
    pub(super) digest: &'a str,
    pub(super) excluded: &'a BTreeSet<String>,
}

impl Batch<'_> {
    fn put(&self, s: &Stored) -> RecordPut {
        RecordPut::new(
            PROPOSAL,
            s.proposal.id.clone(),
            s.proposal.to_json(),
            envelope(&self.call.space, self.at, Origin::UserStated),
            Expect::Hash(s.hash.clone()),
        )
    }

    fn plan(&self, s: &Stored, ideas: &Ideas) -> Plan {
        let p = &s.proposal;
        let before = p
            .idea
            .as_ref()
            .and_then(|id| ideas.seen.get(id))
            .cloned()
            .unwrap_or(Value::Null);
        let mut plan = Plan {
            digest: self.digest.into(),
            part: self.part.into(),
            caller: self.call.principal.clone(),
            level: self.level.into(),
            at: self.at.into(),
            staged_by: s.by.clone(),
            original: s.hash.clone(),
            subject: subject(p),
            page: ideas.page.clone(),
            before,
            excluded: self.excluded.contains(&p.id),
            step: None,
            armed: false,
        };
        if let Some(previous) = &s.plan {
            // A fresh confirmation can take over a stopped plan. Preserve the
            // prior decision's proof when its wording has already changed.
            if previous.matches(self.call, self.part, self.digest) {
                plan.original = previous.original.clone();
            }
            if !previous.excluded
                && previous.before[3] != "affirmed"
                && plan.before[3] == "affirmed"
                && previous.subject == plan.subject
                && previous.before[2] == plan.before[2]
            {
                plan.before[3] = previous.before[3].clone();
                plan.level = previous.level.clone();
                plan.at = previous.at.clone();
                plan.excluded = false;
            }
        }
        plan
    }

    pub(super) fn run(&self, items: Vec<Stored>, ideas: &Ideas) -> Result<ResultSet, HostError> {
        let mut result = ResultSet::default();
        let positions: std::collections::BTreeMap<_, _> = items
            .iter()
            .enumerate()
            .map(|(index, row)| (row.proposal.id.as_str(), index))
            .collect();
        let mut prepared = items.clone();
        for row in &mut prepared {
            let mut plan = self.plan(row, ideas);
            if row.proposal.decide != "affirm" {
                if let Some(old) = &row.plan
                    && old.step.is_some()
                {
                    plan.step = old.step.clone();
                    plan.armed = old.armed;
                    if old.armed
                        && let Some(step) = &plan.step
                        && step.started(self.cx, self.call, &row.proposal, &row.proposal.id)?
                    {
                        plan.excluded = false;
                        plan.level = old.level.clone();
                        plan.at = old.at.clone();
                    }
                } else {
                    plan.step = Some(Step::freeze(
                        self.cx,
                        self.call,
                        row,
                        false,
                        &mut 0,
                        0,
                        row.proposal
                            .target
                            .as_ref()
                            .and_then(|t| ideas.targets.get(t))
                            .map(Vec::as_slice),
                    )?);
                }
            }
            row.proposal.effect = Some(json!({"plan":plan}));
            row.plan = Some(plan);
        }
        let width = self.capacity(&prepared)?;
        let mut all = Vec::new();
        for chunk in prepared.chunks(HOST_PUTS_MAX as usize) {
            let rows = chunk.to_vec();
            let puts = rows.iter().map(|row| self.put(row)).collect();
            for (answer, mut row) in put_chunk(self.cx, self.call, puts, rows)? {
                match answer {
                    Ok(meta) => {
                        row.hash = meta.content_hash;
                        all.push(row);
                    }
                    Err(HostError::Conflict { .. }) => result.conflict(&row.proposal),
                    Err(e) => return Err(e),
                }
            }
        }
        // Finish bounded groups before reserving more slots on the same keep.
        for start in (0..all.len()).step_by(width) {
            let end = all.len().min(start + width);
            let planned = &mut all[start..end];
            let mut arm = Vec::new();
            for (index, row) in planned.iter_mut().enumerate() {
                let Some(mut plan) = row.plan.clone() else {
                    continue;
                };
                if plan.excluded || plan.step.is_none() {
                    continue;
                }
                for keep in plan.keeps() {
                    self.receipt(row).change(
                        &keep,
                        if plan.armed {
                            Change::Check
                        } else {
                            Change::Reserve
                        },
                    )?;
                }
                if !plan.armed {
                    plan.armed = true;
                    row.proposal.effect = Some(json!({"plan":plan}));
                    row.plan = Some(plan);
                    arm.push(index);
                }
            }
            let mut refused = BTreeSet::new();
            if !arm.is_empty() {
                let puts = arm.iter().map(|&i| self.put(&planned[i])).collect();
                for (answer, i) in put_chunk(self.cx, self.call, puts, arm)? {
                    match answer {
                        Ok(meta) => planned[i].hash = meta.content_hash,
                        Err(HostError::Conflict { .. }) => {
                            refused.insert(i);
                            result.conflict(&planned[i].proposal);
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
            let planned = &all[start..end];
            let mut marks = Vec::new();
            for (i, row) in planned.iter().enumerate() {
                if refused.contains(&i) {
                    continue;
                }
                let p = &row.proposal;
                if !read_proposal(self.cx, self.call, &p.id)?
                    .is_some_and(|current| current.hash == row.hash)
                {
                    result.conflict(p);
                    continue;
                }
                let plan = row
                    .plan
                    .as_ref()
                    .ok_or_else(|| HostError::Corrupt("missing affirmation plan".into()))?;
                let mut plan = plan.clone();
                let mut marked = p.clone();

                marked.effect = None;
                let outcome = if let Some(step) = &plan.step {
                    if plan.excluded {
                        Ok(Ok(None))
                    } else {
                        let receipt = self.receipt(row);
                        let result = if p.decide == "undo" {
                            undo::execute(&receipt, step, self.level, false)
                        } else {
                            apply::apply_one(&receipt, p, step)
                        };
                        result.map(|r| r.map(Some))
                    }
                } else {
                    self.finish(p, &mut plan)
                        .map(|r| r.map(|o| o.map(|wording| json!({"wording":wording}))))
                };
                if let Err(HostError::NotGranted(_)) = &outcome {
                    // The terminal gate can prove human presence before the
                    // decision service checks that this is the space's person.
                    // Give back what no decision has touched, in every batch.
                    if result.applied.is_empty()
                        && !marks.iter().any(|s: &Stored| s.proposal.state == "applied")
                    {
                        self.give_back(&all);
                    }
                }
                let outcome = outcome?;
                if plan.armed
                    && !matches!(outcome, Ok(Some(_)))
                    && let Some(step) = &plan.step
                {
                    step.discard(self.cx, self.call, self.at)?;
                }
                match outcome {
                    Ok(Some(effect)) => {
                        marked.state = "applied".into();
                        marked.effect = Some(effect);
                    }
                    Ok(None) => marked.state = "pulled".into(),
                    Err(reason) => {
                        marked.state = "skipped".into();
                        marked.skipped_for = Some(reason.into());
                    }
                }
                if plan.step.is_some() {
                    let effect = marked.effect.get_or_insert_with(|| json!({}));
                    effect["completion"] = json!({"digest":self.digest,"part":self.part,"caller":self.call.principal,"keeps":plan.keeps()});
                }
                marked.decided_at = Some(plan.at);
                marked.decided = Some(json!({"level":plan.level}));
                let mut row = row.clone();
                row.proposal = marked;
                marks.push(row);
            }
            for chunk in marks.chunks(HOST_PUTS_MAX as usize) {
                let puts = chunk.iter().map(|s| self.put(s)).collect();
                for (answer, row) in put_chunk(self.cx, self.call, puts, chunk.iter().collect())? {
                    let p = &row.proposal;
                    match answer {
                        Ok(_) => {}
                        Err(HostError::Conflict { .. }) => {
                            // Preserve the existing unstage race rule only for the
                            // very proposal whose decision actually ran.
                            let Some(current) = read_proposal(self.cx, self.call, &p.id)? else {
                                result.conflict(p);
                                continue;
                            };
                            let mut staged = current.proposal.clone();
                            staged.state = "staged".into();
                            staged.decided_at = None;
                            if p.state != "applied"
                                || current.proposal.state != "unstaged"
                                || !row
                                    .plan
                                    .as_ref()
                                    .is_some_and(|plan| plan.subject == subject(&staged))
                            {
                                result.conflict(p);
                                continue;
                            }
                            super::write_proposal(
                                self.cx,
                                self.call,
                                &current,
                                p,
                                Origin::UserStated,
                                self.at,
                            )?;
                        }
                        Err(e) => return Err(e),
                    }
                    if let Some(plan) = &row.plan {
                        for k in plan.keeps() {
                            self.receipt(row).change(&k, Change::Cleanup)?;
                        }
                    }
                    match p.state.as_str() {
                        "applied" => result.applied.push(p.decide.clone()),
                        "pulled" => result
                            .pulled
                            .push(json!({"proposal":p.id,"idea":p.idea,"decide":p.decide})),
                        _ => result
                            .skipped
                            .push(json!({"proposal":p.id,"reason":p.skipped_for})),
                    }
                }
            }
        }
        result.skipped.sort_by_key(|item| {
            positions
                .get(item["proposal"].as_str().unwrap_or_default())
                .copied()
        });
        Ok(result)
    }

    /// Whether a planned decision has already changed anything.
    fn started(&self, row: &Stored, plan: &Plan) -> Result<bool, HostError> {
        let p = &row.proposal;
        if let Some(step) = &plan.step {
            return step.started(self.cx, self.call, p, &p.id);
        }
        let (Some(idea), Some(n)) = (&p.idea, p.version) else {
            return Ok(false);
        };
        Ok(plan.before[3] != "affirmed"
            && apply::affirmed(self.cx, self.call, &wording_id(idea, n))? == Some(true))
    }

    /// Return the proposals whose decision never started to plain staged ones, so that they can
    /// be unstaged or replaced, and free their slots. The call is failing already: a proposal
    /// that cannot be returned keeps its plan, which another confirmation takes over.
    fn give_back(&self, rows: &[Stored]) {
        let free: Vec<_> = rows
            .iter()
            .filter(|row| {
                let current = read_proposal(self.cx, self.call, &row.proposal.id);
                let ours = matches!(current, Ok(Some(now)) if now.hash == row.hash);
                row.plan.as_ref().filter(|_| ours).is_some_and(|plan| {
                    matches!(self.started(row, plan), Ok(false))
                        && plan
                            .step
                            .as_ref()
                            .is_none_or(|s| s.discard(self.cx, self.call, self.at).is_ok())
                })
            })
            .collect();
        for chunk in free.chunks(HOST_PUTS_MAX as usize) {
            let puts = chunk
                .iter()
                .map(|row| {
                    let mut put = self.put(row);
                    // The host seals this write under the current actor.
                    put.body["effect"] = json!({"stagedBy":row.by});
                    put
                })
                .collect();
            let Ok(answers) = put_chunk(self.cx, self.call, puts, chunk.to_vec()) else {
                continue;
            };
            for (answer, row) in answers {
                if answer.is_ok()
                    && let Some(plan) = &row.plan
                {
                    for keep in plan.keeps() {
                        let _ = self.receipt(row).change(&keep, Change::Cleanup);
                    }
                }
            }
        }
    }

    // Check every keep before the first plan write. Existing owners can
    // always finish, even if their keep has no slots left.
    fn capacity(&self, rows: &[Stored]) -> Result<usize, HostError> {
        let mut width = HOST_PUTS_MAX as usize;
        let own: BTreeSet<_> = rows.iter().map(|r| r.proposal.id.as_str()).collect();
        for row in rows {
            let Some(plan) = &row.plan else { continue };
            if plan.excluded && !plan.armed {
                continue;
            }
            for key in plan.keeps() {
                let Some(stored) = read_idea(self.cx, self.call, &key)? else {
                    continue;
                };
                let progress = stored.idea.progress;
                if plan.armed && !progress.contains_key(&row.proposal.id) {
                    return Err(super::receipts::conflict());
                }
                let mut used = 0;
                for owner in progress.keys() {
                    if !own.contains(owner.as_str())
                        && !super::receipts::finished(self.cx, self.call, owner)?
                    {
                        used += 1;
                    }
                }
                if used >= super::receipts::LIMIT {
                    return Err(HostError::Busy("unfinished Ideas reviews".into()));
                }
                width = width.min(super::receipts::LIMIT - used);
            }
        }
        Ok(width)
    }

    fn receipt<'a>(&'a self, row: &'a Stored) -> Receipt<'a> {
        Receipt {
            cx: self.cx,
            call: self.call,
            at: self.at,
            owner: &row.proposal.id,
            hash: &row.hash,
        }
    }

    fn finish(
        &self,
        p: &Proposal,
        plan: &mut Plan,
    ) -> Result<Result<Option<String>, &'static str>, HostError> {
        // plan() keeps excluded false only when an earlier decision needs a mark.
        if plan.excluded {
            return Ok(Ok(None));
        }
        let Some(stored) = read_idea(self.cx, self.call, p.idea.as_deref().unwrap_or_default())?
        else {
            return Ok(Err("not-readable"));
        };
        if stored.idea.state != "live" || Some(stored.idea.held) != p.version {
            return Ok(Err("idea-changed"));
        }
        let id = stored.idea.held_id();
        let Some(wording) = read(self.cx, self.call, WORDING, &id)? else {
            return Ok(Err("not-readable"));
        };
        let affirmed = wording
            .label
            .as_ref()
            .is_some_and(|l| l.standing == Standing::Affirmed);
        if affirmed && plan.before[3] != "affirmed" {
            // Another confirmation may have completed this exact wording.
            // Prefer the standing decision's proof over the resuming caller's.
            if let Some(proof) = wording.label.and_then(|label| label.affirmed) {
                plan.level = proof.level;
                plan.at = proof.at;
            }
            return Ok(Ok(Some(id)));
        }
        if self.excluded.contains(&p.id) {
            return Ok(Ok(None));
        }
        if affirmed || plan.before[3] == "affirmed" {
            return Ok(Err("already"));
        }
        apply::decide(self.cx, self.call, &id, Decision::Affirm)?;
        Ok(Ok(Some(id)))
    }
}
