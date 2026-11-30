//! Group `memory_exactness` (phase 6 section 3.2 for memory, moved here from the embedded
//! backend's `partitioned_stats.rs`): recall's BM25 over the reader's statistics, and the tier,
//! time and id order after it, as differential probes; lists and counts under the reader filter.

use std::sync::Arc;

use super::super::memory::{ADA, BO, P_ADA, P_BO, list_query};
use super::super::{CaseResult, Ctx, Env, ensure, ensure_eq, pass, reader, samples, skip};
use crate::memory::{
    AsOf, Forget, ForgetSelector, Invalidate, InvalidationReason, MemoryStore, MemoryWrite,
    ReadFlags, RecallPage, RecallQuery, ScopeQuery,
};
use crate::{Authority, MemoryQuery, ReaderFilter};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    ("unreadable_records_change_no_byte_of_a_recall", recall),
    ("ties_order_by_tier_then_recency_then_id", ties),
    ("unreadable_records_change_no_list_or_count", lists),
];

const NOW: i64 = samples::MEMORY_AT + 60_000;

fn bo() -> ReaderFilter {
    reader(&["space", P_BO])
}

fn ada() -> ReaderFilter {
    reader(&["space", P_ADA])
}

/// A store and its memory.
type WithMemory = (super::super::Fresh, Arc<dyn MemoryStore>);

fn memory_of(env: &Env<'_>) -> Result<Option<WithMemory>, String> {
    let f = env.fresh()?;
    let Some(memory) = f.stores.memory.clone() else {
        return Ok(None);
    };
    Ok(Some((f, memory)))
}

fn entry(n: u64, owner: &str, access: &str, subject: &str, text: &str) -> MemoryWrite {
    let mut e = samples::memory_entry(n, owner, &[access], subject, text);
    samples::agree(&mut e);
    e
}

fn write(memory: &dyn MemoryStore, at: i64, entries: Vec<MemoryWrite>) -> Result<(), String> {
    for batch in entries.chunks(crate::memory::MAX_MEMORY_BATCH) {
        memory
            .write(samples::memory_batch(at, batch.to_vec()))
            .ctx("write")?;
    }
    Ok(())
}

fn query(text: &str) -> Result<RecallQuery, String> {
    Ok(RecallQuery {
        query: MemoryQuery::parse(text).ctx("parse")?,
        scope: ScopeQuery::default(),
        classes: Vec::new(),
        tags: Vec::new(),
        authorities: Vec::new(),
        push: None,
        as_of: AsOf::at(NOW),
        flags: ReadFlags {
            include_flagged: true,
            include_expired: false,
            now: NOW,
        },
        limit: 200,
    })
}

fn recall_of(
    memory: &dyn MemoryStore,
    text: &str,
    reader: &ReaderFilter,
) -> Result<RecallPage, String> {
    memory.recall(&query(text)?, reader).ctx("recall")
}

/// Bo's records: `alpha` is rare for him and `beta` common, so the `alpha` record leads.
fn bos(memory: &dyn MemoryStore) -> Result<(), String> {
    let mut entries = vec![
        entry(1, BO, P_BO, "Alpha note", "alpha alpha comes first for bo"),
        entry(2, BO, P_BO, "Beta note", "beta beta comes second for bo"),
        entry(3, BO, "space", "Beta again", "beta in the team space"),
        entry(4, BO, P_BO, "More beta", "beta once more"),
    ];
    for n in 0..12 {
        entries.push(entry(
            10 + n,
            BO,
            P_BO,
            &format!("Filler {n}"),
            &format!("filler words number {n}"),
        ));
    }
    write(memory, samples::MEMORY_AT, entries)
}

const TEXTS: [&str; 7] = [
    "alpha beta",
    "alpha",
    "beta",
    "+beta alpha",
    "be*",
    "\"beta note\"",
    "subject:beta",
];

fn recall(env: &Env<'_>) -> CaseResult {
    let Some((_f, memory)) = memory_of(env)? else {
        return skip("the backend's stores carry no memory store");
    };
    bos(&*memory)?;
    let before: Vec<RecallPage> = TEXTS
        .iter()
        .map(|t| recall_of(&*memory, t, &bo()))
        .collect::<Result<_, _>>()?;
    ensure_eq(
        before[0].hits.first().map(|h| h.record.id.clone()),
        Some(samples::memory_id(1)),
        "alpha is rarer than beta for bo",
    )?;
    let ada_before = recall_of(&*memory, "alpha beta", &ada())?;
    // Ada's records make `alpha` common and lengthen the average record, for her alone; then
    // one is invalidated and one forgotten.
    let hidden: Vec<MemoryWrite> = (0..120)
        .map(|n| {
            entry(
                100 + n,
                ADA,
                P_ADA,
                "Alpha everywhere",
                &format!("alpha {} beta? no", "padding ".repeat(n as usize)),
            )
        })
        .collect();
    write(&*memory, samples::MEMORY_AT + 1000, hidden)?;
    memory
        .invalidate(
            Invalidate {
                id: samples::memory_id(105),
                at: samples::MEMORY_AT + 2000,
                valid_until: samples::MEMORY_AT + 2000,
                by: ADA.to_owned(),
                reason: InvalidationReason::Outdated,
                note: None,
                expect_version: None,
                trace_id: None,
            },
            &ada(),
        )
        .ctx("invalidate")?;
    memory
        .forget(Forget {
            owner: ADA.to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(106)]),
            at: samples::MEMORY_AT + 3000,
            trace_id: None,
        })
        .ctx("forget")?;
    for (text, expected) in TEXTS.iter().zip(&before) {
        ensure_eq(
            &recall_of(&*memory, text, &bo())?,
            expected,
            &format!("`{text}`: bo's recall moved with ada's records"),
        )?;
    }
    ensure(
        recall_of(&*memory, "alpha beta", &ada())? != ada_before,
        "ada's own recall reads her records",
    )?;
    pass()
}

fn ties(env: &Env<'_>) -> CaseResult {
    let Some((_f, memory)) = memory_of(env)? else {
        return skip("the backend's stores carry no memory store");
    };
    let mut agent = entry(1, BO, P_BO, "Tied", "kumquat orchard");
    samples::set_authority(&mut agent, Authority::Agent);
    let mut person = entry(2, BO, P_BO, "Tied", "kumquat orchard");
    samples::set_authority(&mut person, Authority::Person);
    let mut tool = entry(3, BO, P_BO, "Tied", "kumquat orchard");
    samples::set_authority(&mut tool, Authority::Tool);
    // Other words of the same length, so they tie without being one record observed twice.
    let agent_two = entry(5, BO, P_BO, "Tied", "kumquat grove");
    let agent_one = entry(4, BO, P_BO, "Tied", "kumquat field");
    // One authority per batch; the agent's are newest, and two of them tie in time too.
    write(&*memory, samples::MEMORY_AT, vec![person])?;
    write(&*memory, samples::MEMORY_AT + 10, vec![tool])?;
    write(&*memory, samples::MEMORY_AT + 20, vec![agent])?;
    write(
        &*memory,
        samples::MEMORY_AT + 30,
        vec![agent_two, agent_one],
    )?;
    let ids: Vec<String> = recall_of(&*memory, "kumquat", &bo())?
        .hits
        .into_iter()
        .map(|h| h.record.id)
        .collect();
    ensure_eq(
        ids,
        [2, 3, 4, 5, 1]
            .iter()
            .map(|n| samples::memory_id(*n))
            .collect::<Vec<_>>(),
        "equal scores: person, then tool, then agent newest first, then by id",
    )?;
    pass()
}

fn lists(env: &Env<'_>) -> CaseResult {
    let Some((_f, memory)) = memory_of(env)? else {
        return skip("the backend's stores carry no memory store");
    };
    bos(&*memory)?;
    let view = |m: &dyn MemoryStore| -> Result<String, String> {
        let page = m.list(&list_query(NOW), &bo()).ctx("list")?;
        let counts = m
            .counts(NOW, 7 * crate::memory::DAY_MS, &bo())
            .ctx("counts")?;
        Ok(format!("{:?}\n{counts:?}", page.items))
    };
    let before = view(&*memory)?;
    let hidden: Vec<MemoryWrite> = (0..30)
        .map(|n| entry(200 + n, ADA, P_ADA, "Hidden", &format!("hidden record {n}")))
        .collect();
    write(&*memory, samples::MEMORY_AT + 1000, hidden)?;
    memory
        .forget(Forget {
            owner: ADA.to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(201)]),
            at: samples::MEMORY_AT + 3000,
            trace_id: None,
        })
        .ctx("forget")?;
    ensure_eq(view(&*memory)?, before, "bo's list and counts")?;
    pass()
}
