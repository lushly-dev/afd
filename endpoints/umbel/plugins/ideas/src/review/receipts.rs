//! Sighting changes and their receipts share the kept idea's revision.
//! A zero entry reserves the slot before the proposal is armed. Once armed,
//! absence is ambiguous (an old writer may have dropped it), never permission
//! to apply the change again.
use super::{CAS_TRIES, read_proposal};
use crate::{
    Call,
    records::{IDEA, put, read_idea},
};
use umbel_sdk::{Cx, HostError};
use umbel_store::{ContentHash, Expect, Origin};

pub(super) const LIMIT: usize = 16;
pub(super) fn conflict() -> HostError {
    HostError::Conflict { current: None }
}

pub(super) struct Receipt<'a> {
    pub cx: &'a Cx,
    pub call: &'a Call,
    pub at: &'a str,
    pub owner: &'a str,
    pub hash: &'a ContentHash,
}

#[derive(Clone, Copy)]
pub(super) enum Change {
    Reserve,
    Check,
    Add(u64, u64),
    Subtract(u64, u64),
    Cleanup,
}

/// Whether a proposal has no change under way: it is decided, or its plan was given back.
pub(super) fn finished(cx: &Cx, call: &Call, id: &str) -> Result<bool, HostError> {
    Ok(read_proposal(cx, call, id)?.is_some_and(|row| row.plan.is_none()))
}
impl Receipt<'_> {
    pub(super) fn covered(&self, keep: &str, ordinal: u64) -> Result<bool, HostError> {
        let stored = read_idea(self.cx, self.call, keep)?.ok_or_else(conflict)?;
        let owner = read_proposal(self.cx, self.call, self.owner)?.ok_or_else(conflict)?;
        if owner.proposal.state != "staged" || owner.hash != *self.hash {
            return Err(conflict());
        }
        Ok(*stored.idea.progress.get(self.owner).ok_or_else(conflict)? >= ordinal)
    }

    pub(super) fn change(&self, keep: &str, change: Change) -> Result<(), HostError> {
        for _ in 0..CAS_TRIES {
            // Always read K before U. Even if the slow worker read U before
            // cleanup, its write cannot pass K's revision after cleanup.
            let stored = read_idea(self.cx, self.call, keep)?.ok_or_else(conflict)?;
            let mut idea = stored.idea;
            let owner = read_proposal(self.cx, self.call, self.owner)?.ok_or_else(conflict)?;
            let last = idea.progress.get(self.owner).copied();
            if matches!(change, Change::Cleanup) {
                // A staged proposal needs its entry only while it holds a plan.
                if owner.plan.is_some() || idea.progress.remove(self.owner).is_none() {
                    return Ok(());
                }
            } else {
                if owner.proposal.state != "staged" || &owner.hash != self.hash {
                    return Err(conflict());
                }
                match change {
                    Change::Reserve => {
                        // An entry already there is written again: the new revision stops the
                        // cleanup of a plan given back from removing it.
                        for id in idea.progress.clone().keys() {
                            if finished(self.cx, self.call, id)? {
                                idea.progress.remove(id);
                            }
                        }
                        if last.is_none() && idea.progress.len() >= LIMIT {
                            return Err(conflict());
                        }
                        idea.progress.insert(self.owner.into(), last.unwrap_or(0));
                    }
                    Change::Check => return last.map(|_| ()).ok_or_else(conflict),
                    Change::Subtract(n, count) | Change::Add(n, count) => {
                        if last.ok_or_else(conflict)? >= n {
                            return Ok(());
                        }
                        idea.sightings = if matches!(change, Change::Subtract(..)) {
                            idea.sightings.saturating_sub(count).max(1)
                        } else {
                            idea.sightings.checked_add(count).ok_or_else(conflict)?
                        };
                        idea.progress.insert(self.owner.into(), n);
                    }
                    Change::Cleanup => return Err(conflict()),
                }
            }
            match put(
                self.cx,
                self.call,
                IDEA,
                keep,
                idea.to_json(),
                Expect::Rev(stored.rev),
                Origin::UserStated,
                self.at,
            ) {
                Ok(_) => return Ok(()),
                Err(HostError::Conflict { .. }) => {}
                Err(e) => return Err(e),
            }
        }
        Err(conflict())
    }
}
