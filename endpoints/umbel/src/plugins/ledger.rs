//! What a call did to the stores, kept for the plugin gate (phase 2 specification, section 3.3,
//! rules 6 and 8).
//!
//! The services of a call record the revisions it wrote and whether it touched a store or a
//! file; the plugin gate reads the record after the handler returns and sets
//! `dev.umbel/changes` and `dev.umbel/replay`. The two meet by the call's trace id: a middleware
//! cannot change what a handler sees, so the context cannot carry the record. Every surface sets
//! a trace id; two concurrent calls that share (or both lack) one would share a record, which
//! affects the event's `changes` range, the replay stamp, and the erasure notice and authority
//! (#3416). The access of a lane writer's event is kept apart, per dispatch ([`Invocation`]).

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

/// The authorities the host assigned to the memory records one call wrote.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) enum Assigned {
    /// None yet.
    #[default]
    Nothing,
    /// One authority, for every record.
    One(String),
    /// Several: the event's authority is `null`.
    Mixed,
}

/// What one call did.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct CallRecord {
    /// Whether the call used a store, the content grant or `as_reader`: replay returns the
    /// journaled result and never re-runs the handler against a different store.
    pub(crate) used: bool,
    /// The lowest revision the call wrote.
    pub(crate) from_rev: u64,
    /// The highest.
    pub(crate) to_rev: u64,
    /// How many revisions it wrote.
    pub(crate) count: u64,
    /// The memory revisions it wrote (phase 3 section 6.4): their own sequence, recorded apart.
    pub(crate) memory: RevRange,
    /// The authorities the host assigned to the memory records the call wrote (section 3.3).
    pub(crate) authority: Assigned,
    /// `{ by, at, priorAuthority }` of a `memory-confirm` the host performed.
    pub(crate) confirmation: Option<serde_json::Value>,
    /// `{ erasers, count, request, plan }` of a `memory-erase` the host performed (phase 5
    /// section 8.4): the erased principal's notice.
    pub(crate) erasure: Option<serde_json::Value>,
    /// Whether the call forgot or erased a memory record: the plugin gate then drains the erasure
    /// log (phase 5 section 8.5).
    pub(crate) erased: bool,
}

/// What one invocation of a plugin command did, keyed by its dispatch id (AFD's
/// `CommandContext::dispatch_id`, fresh for every dispatch and never the caller's) rather than
/// by trace id: a caller chooses an `afd-pipe` pipeline's id, from which its steps' trace ids
/// derive, so two callers' calls can share a trace id, and the access of one call's event must
/// never come from another's records (#3296).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Invocation {
    /// The space and stored access set of each declared record the call put or decided, each
    /// distinct pair once.
    pub(crate) records: BTreeSet<(String, Vec<String>)>,
    /// Whether the call wrote any store revision, declared or not.
    pub(crate) wrote: bool,
}

impl Invocation {
    /// Who, reading `event_space`'s events, may read every declared record the call put or
    /// decided: the [`meet`] of their access sets. A record of another space contributes an empty
    /// set, since a reader of this space may not read that one (the plugin gate refuses such a
    /// call, and suppresses the event of one that reaches it: [`Self::elsewhere`]). `None` when
    /// the call touched no declared record; empty when no reader may read them all.
    pub(crate) fn access(&self, event_space: &str) -> Option<Vec<String>> {
        let mut sets = self.records.iter().map(|(space, tokens)| {
            if space == event_space {
                tokens.clone()
            } else {
                Vec::new()
            }
        });
        let first = sets.next()?;
        let first = meet(&first, &first);
        Some(sets.fold(first, |held, set| meet(&held, &set)))
    }

    /// Whether the call put or decided a declared record of a space other than `event_space`.
    pub(crate) fn elsewhere(&self, event_space: &str) -> bool {
        self.records.iter().any(|(space, _)| space != event_space)
    }
}

/// Who may read both of two access sets' readers' records: every reader filter holds `space`
/// (`access::reader_filter`), so a set naming `space` admits every reader of the space and the
/// other set alone bounds the meet; otherwise only the tokens both name. Sorted, deduplicated;
/// empty when no token is common.
pub(crate) fn meet(a: &[String], b: &[String]) -> Vec<String> {
    let space = |set: &[String]| set.iter().any(|token| token == "space");
    let mut out: Vec<String> = if space(a) {
        b.to_vec()
    } else if space(b) {
        a.to_vec()
    } else {
        a.iter()
            .filter(|token| b.contains(token))
            .cloned()
            .collect()
    };
    out.sort();
    out.dedup();
    out
}

/// A range of revisions of one sequence.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct RevRange {
    /// The lowest revision.
    pub(crate) from_rev: u64,
    /// The highest.
    pub(crate) to_rev: u64,
    /// How many.
    pub(crate) count: u64,
}

impl RevRange {
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    fn add(&mut self, from: u64, to: u64, count: u64) {
        self.from_rev = if self.count == 0 {
            from
        } else {
            self.from_rev.min(from)
        };
        self.to_rev = self.to_rev.max(to);
        self.count += count;
    }
}

/// The records of the calls in flight, by trace id, and of each invocation, by its dispatch id.
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    calls: Mutex<HashMap<String, CallRecord>>,
    invocations: Mutex<HashMap<String, Invocation>>,
}

impl Ledger {
    fn with(&self, trace: &str, change: impl FnOnce(&mut CallRecord)) {
        if let Ok(mut calls) = self.calls.lock() {
            change(calls.entry(trace.to_owned()).or_default());
        }
    }

    /// The call forgot or erased at least one memory record (phase 5 section 8.5).
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) fn note_erased(&self, trace: &str) {
        self.with(trace, |record| record.erased = true);
    }

    /// The call used a store, a file or another principal's view.
    pub(crate) fn note_use(&self, trace: &str) {
        self.with(trace, |record| record.used = true);
    }

    /// The call wrote revision `rev`.
    pub(crate) fn note_write(&self, trace: &str, rev: u64) {
        self.with(trace, |record| {
            record.used = true;
            record.from_rev = if record.count == 0 {
                rev
            } else {
                record.from_rev.min(rev)
            };
            record.to_rev = record.to_rev.max(rev);
            record.count += 1;
        });
    }

    /// Hold a slot for invocation `call` while its handler runs: only a held slot takes notes,
    /// and the slot is released when the returned guard is taken or dropped, so a cancelled or
    /// timed-out call leaves nothing behind, and a write that finishes after it adds nothing.
    pub(crate) fn hold_invocation(self: &Arc<Self>, call: String) -> InvocationSlot {
        if let Ok(mut invocations) = self.invocations.lock() {
            invocations.insert(call.clone(), Invocation::default());
        }
        InvocationSlot {
            ledger: Arc::clone(self),
            call: Some(call),
        }
    }

    fn invocation(&self, call: &str, change: impl FnOnce(&mut Invocation)) {
        if let Ok(mut invocations) = self.invocations.lock()
            && let Some(invocation) = invocations.get_mut(call)
        {
            change(invocation);
        }
    }

    /// Invocation `call` put or decided a declared record of `space` whose stored access set is
    /// `tokens`.
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) fn note_record_access(&self, call: &str, space: &str, tokens: &[String]) {
        self.invocation(call, |invocation| {
            let mut tokens = tokens.to_vec();
            tokens.sort();
            tokens.dedup();
            invocation.records.insert((space.to_owned(), tokens));
        });
    }

    /// Invocation `call` wrote a store revision.
    pub(crate) fn note_invocation_write(&self, call: &str) {
        self.invocation(call, |invocation| invocation.wrote = true);
    }

    fn release(&self, call: &str) -> Invocation {
        self.invocations
            .lock()
            .ok()
            .and_then(|mut invocations| invocations.remove(call))
            .unwrap_or_default()
    }

    /// The call wrote `count` memory revisions from `from` to `to` (another process may have
    /// written between them).
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) fn note_memory(&self, trace: &str, from: u64, to: u64, count: u64) {
        self.with(trace, |record| {
            record.used = true;
            if count > 0 && from >= 1 && from <= to {
                record.memory.add(from, to, count);
            }
        });
    }

    /// The host assigned `authority` to the memory records the call wrote.
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) fn note_authority(&self, trace: &str, authority: &str) {
        self.with(trace, |record| {
            record.authority = match std::mem::take(&mut record.authority) {
                Assigned::Nothing => Assigned::One(authority.to_owned()),
                Assigned::One(seen) if seen == authority => Assigned::One(seen),
                _ => Assigned::Mixed,
            };
        });
    }

    /// The host performed a confirmation, `{ by, at, priorAuthority }`.
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) fn note_confirmation(&self, trace: &str, confirmation: serde_json::Value) {
        self.with(trace, |record| record.confirmation = Some(confirmation));
    }

    /// The host performed an erase, `{ erasers, count, request, plan }`.
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) fn note_erasure(&self, trace: &str, erasure: serde_json::Value) {
        self.with(trace, |record| record.erasure = Some(erasure));
    }

    /// Take (and forget) the record of the call `trace`.
    pub(crate) fn take(&self, trace: &str) -> CallRecord {
        self.calls
            .lock()
            .ok()
            .and_then(|mut calls| calls.remove(trace))
            .unwrap_or_default()
    }
}

/// An invocation's held slot ([`Ledger::hold_invocation`]).
#[derive(Debug)]
pub(crate) struct InvocationSlot {
    ledger: Arc<Ledger>,
    /// `None` once taken.
    call: Option<String>,
}

impl InvocationSlot {
    /// What the invocation did, releasing its slot.
    pub(crate) fn take(mut self) -> Invocation {
        self.call
            .take()
            .map(|call| self.ledger.release(&call))
            .unwrap_or_default()
    }
}

impl Drop for InvocationSlot {
    fn drop(&mut self) {
        if let Some(call) = self.call.take() {
            let _ = self.ledger.release(&call);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_authority_is_kept_and_several_are_mixed() {
        let ledger = Ledger::default();
        ledger.note_authority("a", "agent");
        ledger.note_authority("a", "agent");
        assert_eq!(ledger.take("a").authority, Assigned::One("agent".into()));
        ledger.note_authority("b", "agent");
        ledger.note_authority("b", "person");
        ledger.note_authority("b", "agent");
        assert_eq!(ledger.take("b").authority, Assigned::Mixed);
        assert_eq!(ledger.take("c").authority, Assigned::Nothing);
    }

    fn set(tokens: &[&str]) -> Vec<String> {
        tokens.iter().map(|token| (*token).to_owned()).collect()
    }

    #[test]
    fn meet_bounds_by_the_narrower_set_and_space_admits_every_reader() {
        assert_eq!(meet(&set(&["space"]), &set(&["space"])), set(&["space"]));
        assert_eq!(
            meet(&set(&["space"]), &set(&["group:growers"])),
            set(&["group:growers"])
        );
        assert_eq!(
            meet(&set(&["principal:human:ada"]), &set(&["space"])),
            set(&["principal:human:ada"])
        );
        assert_eq!(
            meet(
                &set(&["group:growers", "principal:human:ada"]),
                &set(&["principal:human:ada", "group:other"])
            ),
            set(&["principal:human:ada"])
        );
        assert!(meet(&set(&["principal:human:ada"]), &set(&["group:growers"])).is_empty());
    }

    #[test]
    fn an_invocation_meets_its_records_and_a_record_of_another_space_admits_no_one() {
        let ledger = Arc::new(Ledger::default());
        let one = ledger.hold_invocation("1".into());
        let two = ledger.hold_invocation("2".into());
        ledger.note_record_access("1", "alpha", &set(&["space"]));
        ledger.note_record_access("1", "alpha", &set(&["principal:human:ada"]));
        ledger.note_record_access("2", "alpha", &set(&["space"]));
        ledger.note_invocation_write("2");
        let one = one.take();
        assert_eq!(one.access("alpha"), Some(set(&["principal:human:ada"])));
        assert!(!one.wrote);
        let two = two.take();
        assert_eq!(
            two.access("alpha"),
            Some(set(&["space"])),
            "another invocation's records are not this one's, whatever their trace ids"
        );
        assert!(two.wrote);
        assert_eq!(
            two.access("beta"),
            Some(Vec::new()),
            "alpha's readers are not beta's"
        );
        let three = ledger.hold_invocation("3".into());
        ledger.note_record_access("3", "beta", &set(&["group:growers", "space"]));
        assert_eq!(
            three.take().access("alpha"),
            Some(Vec::new()),
            "a grower who reads alpha may not read beta"
        );
        assert_eq!(Invocation::default().access("alpha"), None);
        let four = ledger.hold_invocation("4".into());
        ledger.note_record_access("4", "beta", &set(&["space"]));
        let four = four.take();
        assert!(
            four.elsewhere("alpha"),
            "a beta record behind an alpha event"
        );
        assert!(!four.elsewhere("beta"));
        assert!(!Invocation::default().elsewhere("alpha"));
    }

    #[test]
    fn a_released_or_dropped_slot_takes_no_note() {
        let ledger = Arc::new(Ledger::default());
        ledger.note_invocation_write("unheld");
        assert_eq!(ledger.release("unheld"), Invocation::default());
        let dropped = ledger.hold_invocation("4".into());
        ledger.note_invocation_write("4");
        drop(dropped);
        ledger.note_record_access("4", "alpha", &set(&["space"]));
        assert_eq!(ledger.release("4"), Invocation::default());
        assert!(ledger.invocations.lock().unwrap().is_empty());
    }

    #[test]
    fn writes_make_a_range_and_a_count_and_take_forgets() {
        let ledger = Ledger::default();
        assert_eq!(ledger.take("t"), CallRecord::default());
        ledger.note_write("t", 7);
        ledger.note_write("t", 5);
        ledger.note_write("t", 9);
        ledger.note_use("u");
        assert_eq!(
            ledger.take("t"),
            CallRecord {
                used: true,
                from_rev: 5,
                to_rev: 9,
                count: 3,
                ..CallRecord::default()
            }
        );
        assert_eq!(ledger.take("t"), CallRecord::default());
        assert!(ledger.take("u").used);
        ledger.note_memory("m", 4, 6, 3);
        ledger.note_memory("m", 2, 2, 1);
        ledger.note_memory("m", 0, 0, 0);
        let memory = ledger.take("m");
        assert!(memory.used);
        assert_eq!(memory.count, 0, "memory revisions are their own sequence");
        assert_eq!(
            memory.memory,
            RevRange {
                from_rev: 2,
                to_rev: 6,
                count: 4
            }
        );
    }
}
