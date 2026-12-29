//! Reading memory (phase 4 specification, section 4.1; owner decision 4): `memory_list` under the
//! caller's reader filter, filtered on what the list returns, then `memory_get` of the survivors,
//! oldest first, for the content hash, observations, constraints, confirmation and text. Never a
//! derivation read: what the caller cannot read, the curator never sees.
//!
//! Candidate evaluation lists at most the pack's `max_records` and reads at most `max_gets`, a bounded cost
//! stated rather than a new store projection; what the bounds leave out is counted.
//! Applied sources are checked separately against the caller’s live ids (see [`remove_live`]).
//!
//! `curator-candidates` lists from the newest record each time ([`memory`]). A run continues a
//! **rotating** scan instead ([`scan`], section 7.3): it starts after the state's `scanAfter`,
//! wraps to the newest when it reaches the oldest, and stops where it began, at `max_records`, or
//! once it has listed the `max_gets` records it reads, so it never moves past a record it did not
//! read and every record is reached across runs however many there are.

use umbel_sdk::{Cx, HostError, Outcome};
use umbel_store::memory::{MemoryCursor, MemoryList, MemoryMeta, MemoryOrder, Millis};
use umbel_store::{AsOf, MemoryClass, MemoryRecord, ReadFlags, ScopeQuery};

use crate::fail;
use crate::pack::Settle;

/// The largest list page the store serves.
const PAGE: u32 = umbel_store::memory::MAX_MEMORY_LIST_LIMIT;

/// What one call read, with the counts of what it left out.
#[derive(Debug, Default)]
pub(crate) struct Read {
    /// The records read in full, oldest first.
    pub(crate) records: Vec<MemoryRecord>,
    /// Records listed.
    pub(crate) listed: u64,
    /// Listed records that passed the list filter.
    pub(crate) eligible: u64,
    /// Eligible records not read in full because of `max_gets`; `0` in a rotating scan, which
    /// stops there instead.
    pub(crate) unread: u64,
    /// Readable records whose body did not open, as the store counts them.
    pub(crate) unopened: u64,
    /// Whether the list stopped at a bound with more to come.
    pub(crate) more: bool,
    /// Where a rotating scan continues next; `None` from the newest.
    pub(crate) next: Option<MemoryCursor>,
}

/// Whether a listed version may be a source at `now` (section 4.2 on what the list returns).
fn passes(meta: &MemoryMeta, now: Millis, settle: &Settle) -> bool {
    settle.window(meta.class).is_some()
        && meta.flags.is_empty()
        && settle.admits(meta.authority)
        && meta.valid_from <= now
        && meta.valid_until.is_none_or(|end| end > now)
        && meta.recorded_at <= now
        && meta.expires_at > now
}

/// The caller's readable memory in `space` at `now`, bounded by `settle`, from the newest: it lists
/// on past `max_gets`, so its counts cover everything up to `max_records`.
pub(crate) fn memory(cx: &Cx, space: &str, now: Millis, settle: &Settle) -> Result<Read, Outcome> {
    list(cx, space, now, settle, None, None)
}

/// The list query of one page after `after`.
fn page_query(now: Millis, settle: &Settle, after: Option<MemoryCursor>, limit: u32) -> MemoryList {
    MemoryList {
        scope: ScopeQuery::default(),
        classes: vec![MemoryClass::Semantic, MemoryClass::Procedural],
        tags: Vec::new(),
        authorities: settle.authorities.clone(),
        push: None,
        as_of: AsOf::at(now),
        flags: ReadFlags::at(now),
        order: MemoryOrder::Recorded,
        after,
        limit,
    }
}

/// The caller's readable memory in `space` at `now`, bounded by `settle`, listed from just after
/// `start` (newest first), wrapping to the newest at the end and stopping where it began or before
/// the first record past `max_gets` eligible ones.
pub(crate) fn scan(
    cx: &Cx,
    space: &str,
    now: Millis,
    settle: &Settle,
    start: Option<MemoryCursor>,
) -> Result<Read, Outcome> {
    let gets = usize::try_from(settle.max_gets).unwrap_or(usize::MAX);
    list(cx, space, now, settle, start, Some(gets))
}

/// [`scan`] and [`memory`]: the list stops before the first record past `enough` eligible ones.
fn list(
    cx: &Cx,
    space: &str,
    now: Millis,
    settle: &Settle,
    start: Option<MemoryCursor>,
    enough: Option<usize>,
) -> Result<Read, Outcome> {
    let mut read = Read::default();
    let mut survivors: Vec<(Millis, String)> = Vec::new();
    let mut after = start.clone();
    let mut last: Option<MemoryCursor> = None;
    // After a wrap, items up to and including `start` are new to this run; the first one past it
    // was listed at the beginning.
    let mut wrapped = start.is_none();
    let budget = u64::from(settle.max_records);
    'pages: loop {
        let left = budget.saturating_sub(read.listed);
        if left == 0 {
            read.more = true;
            read.next = after.clone();
            break;
        }
        let full = enough.is_some_and(|enough| survivors.len() >= enough);
        // With enough found, one more record says whether any is left.
        let limit = if full {
            1
        } else {
            u32::try_from(left.min(u64::from(PAGE))).unwrap_or(PAGE)
        };
        let page = match cx.memory_list(space, &page_query(now, settle, after.clone(), limit)) {
            Ok(page) => page,
            Err(HostError::NotProvisioned) => return Ok(read),
            Err(error) => return Err(fail::host(&error)),
        };
        read.unopened += page.unreadable;
        for meta in &page.items {
            if wrapped
                && let Some(begin) = start.as_ref()
                && begin.precedes(meta.recorded_at, &meta.id)
            {
                // Back where this run began: every listable record was reached.
                read.next = None;
                break 'pages;
            }
            if enough.is_some_and(|enough| survivors.len() >= enough) {
                // This record is the next run's first: continue after the last one listed, not
                // after the page.
                read.more = true;
                read.next = last;
                break 'pages;
            }
            read.listed += 1;
            last = Some(MemoryCursor {
                recorded_at: meta.recorded_at,
                id: meta.id.clone(),
            });
            if passes(meta, now, settle) {
                survivors.push((meta.recorded_at, meta.id.clone()));
            }
        }
        if page.next.is_none() {
            if wrapped {
                read.next = None;
                break;
            }
            // The oldest record: start again from the newest, up to where this run began.
            wrapped = true;
            after = None;
            continue;
        }
        after = page.next;
    }
    survivors.sort();
    survivors.dedup_by(|a, b| a.1 == b.1);
    read.eligible = survivors.len() as u64;
    let gets = usize::try_from(settle.max_gets).unwrap_or(usize::MAX);
    read.unread = survivors.len().saturating_sub(gets) as u64;
    for (_, id) in survivors.into_iter().take(gets) {
        if let Some(record) = get(cx, space, &id, now)? {
            read.records.push(record);
        }
    }
    Ok(read)
}

/// `id`'s current version at `now` under the caller's reader filter, as a source must stand:
/// `None` when the caller reads no live, unflagged, unexpired version of it.
pub(crate) fn get(
    cx: &Cx,
    space: &str,
    id: &str,
    now: Millis,
) -> Result<Option<MemoryRecord>, Outcome> {
    match cx.memory_get(space, id, AsOf::at(now), ReadFlags::at(now)) {
        Ok(record) => Ok(record),
        Err(HostError::NotFound(_) | HostError::NotProvisioned) => Ok(None),
        Err(error) => Err(fail::host(&error)),
    }
}

/// Remove the caller's current ids from the requested set, including classes and
/// authorities outside the settle pack. Return whether any rows could not open.
pub(crate) fn remove_live(
    cx: &Cx,
    space: &str,
    principal: &str,
    now: Millis,
    wanted: &mut std::collections::BTreeSet<&str>,
) -> Result<bool, Outcome> {
    let mut query = MemoryList {
        scope: ScopeQuery {
            principal: Some(principal.to_owned()),
            ..ScopeQuery::default()
        },
        classes: vec![],
        tags: vec![],
        authorities: vec![],
        push: None,
        as_of: AsOf::at(now),
        flags: ReadFlags::at(now),
        order: MemoryOrder::Recorded,
        after: None,
        limit: PAGE,
    };
    let mut unreadable = false;
    while !wanted.is_empty() {
        let page = match cx.memory_list(space, &query) {
            Ok(page) => page,
            Err(HostError::NotProvisioned) => break,
            Err(error) => return Err(fail::host(&error)),
        };
        unreadable |= page.unreadable > 0;
        for meta in page.items {
            if meta.scope.principal == principal {
                wanted.remove(meta.id.as_str());
            }
        }
        query.after = page.next;
        if query.after.is_none() {
            break;
        }
    }
    Ok(unreadable)
}
