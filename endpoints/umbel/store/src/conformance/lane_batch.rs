//! Group `lane`'s batch case: `put_declared_records` (#4534), each put in order with its own
//! result.

use serde_json::{Value, json};

use super::lane::{AT, NO_LANE, NS, all, decl, find, ids, lane, note, put, write, writer};
use super::{CaseResult, Ctx, Env, ensure, ensure_eq, pass, samples, skip};
use crate::lane::{DeclaredPutItem, RecordDecl, RecordQuota, RecordRef};
use crate::{Expect, StoreError};

/// One put of a batch, as [`put`] makes it.
fn item(
    decl: &RecordDecl,
    id: &str,
    body: Value,
    access: &[&str],
    expect: Expect,
) -> DeclaredPutItem {
    DeclaredPutItem {
        decl: decl.clone(),
        id: id.to_owned(),
        body,
        envelope: samples::envelope(access, "lane", AT),
        expect,
        lane: write(&[]),
    }
}

/// `put_declared_records` (#4534): each put answers its own result in order and sees the puts
/// before it, and a put refused writes nothing of itself and leaves the rest to go on.
pub(super) fn a_batch(env: &Env<'_>) -> CaseResult {
    let Some((s, _)) = lane(env)? else {
        return skip(NO_LANE);
    };
    let d = &*s.stores.documents;
    let decl = decl()?;
    put(
        d,
        &decl,
        "held",
        note("Stake the beans early.", "north", &["beans"]),
        &["space"],
    )
    .ctx("a put before the batch")?;
    let mut child = item(
        &decl,
        "b",
        note("Beans climb what they are given.", "north", &["beans"]),
        &["space"],
        Expect::Absent,
    );
    child.lane.inherit_access_from = vec![RecordRef::new("note", "a")];
    let results = d
        .put_declared_records(
            NS,
            vec![
                item(
                    &decl,
                    "a",
                    note("Tomatoes like a deep pot.", "south", &["tomatoes"]),
                    &["group:growers"],
                    Expect::Absent,
                ),
                item(
                    &decl,
                    "held",
                    note("Stake the beans late.", "north", &["beans"]),
                    &["space"],
                    Expect::Absent,
                ),
                child,
                item(
                    &decl,
                    "a",
                    note("Tomatoes like a shallow pot.", "south", &["tomatoes"]),
                    &["space"],
                    Expect::Absent,
                ),
            ],
            &writer(),
        )
        .ctx("put_declared_records")?;
    ensure_eq(results.len(), 4, "one result a put")?;
    let a = results[0]
        .as_ref()
        .map_err(|e| format!("the first put: {e}"))?;
    ensure(
        matches!(results[1], Err(StoreError::Conflict { .. })),
        "a put that expects an absent record already held is refused",
    )?;
    let b = results[2]
        .as_ref()
        .map_err(|e| format!("the put after a refused one: {e}"))?;
    ensure_eq(
        b.access.clone(),
        vec!["group:growers".to_owned()],
        "a put inherits access from a record written earlier in the same batch",
    )?;
    ensure(a.meta.rev < b.meta.rev, "the puts are written in order")?;
    ensure(
        matches!(results[3], Err(StoreError::Conflict { .. })),
        "a put sees a record written earlier in the same batch",
    )?;
    let page = find(d, &decl, &all(&decl), &writer())?;
    ensure_eq(ids(&page), vec!["a", "b", "held"], "what the batch wrote")?;
    let held = page
        .items
        .iter()
        .find(|item| item.record.id == "held")
        .ok_or("the held record")?;
    ensure_eq(
        held.record.body["statement"].clone(),
        json!("Stake the beans early."),
        "a refused put leaves the stored record as it was",
    )?;
    let empty = d
        .put_declared_records(NS, Vec::new(), &writer())
        .ctx("an empty batch")?;
    ensure(empty.is_empty(), "an empty batch answers nothing")?;
    // The quota (D212) is each item's, and sees the items before it: a writer allowed one
    // record creates it, is refused a second, and may still rewrite the first.
    let quota = |id: &str, statement: &str| {
        let mut put = item(
            &decl,
            id,
            note(statement, "east", &["peas"]),
            &["space"],
            Expect::Any,
        );
        put.envelope.principal = Some("agent:quota".to_owned());
        put.lane.quota = Some(RecordQuota {
            records: 1,
            postings: u64::MAX,
        });
        put
    };
    let results = d
        .put_declared_records(
            NS,
            vec![
                quota("q1", "Peas want a cool start."),
                quota("q2", "Peas want netting."),
                quota("q1", "Peas want a cool, wet start."),
            ],
            &writer(),
        )
        .ctx("a batch under a quota")?;
    ensure(results[0].is_ok(), "the first record is within the quota")?;
    ensure(
        matches!(results[1], Err(StoreError::RecordQuotaExceeded { .. })),
        "a second record counts the first, written earlier in the batch",
    )?;
    ensure(
        results[2].is_ok(),
        "a rewrite that keeps the charge is admitted after a refused item",
    )?;
    pass()
}
