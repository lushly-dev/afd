//! Conformance case for D169 (#3417): record-to-record access inheritance on declared puts.

use serde_json::{Value, json};

use super::lane::{NO_LANE, lane, writer};
use super::{
    CaseResult, Ctx, Env, conflict, ensure, ensure_eq, everyone, expect_err, pass, reader, samples,
    skip,
};
use crate::lane::{DeclaredPut, LaneWrite, Pointer, RecordDecl, RecordRef, Standing, StandingView};
use crate::{DocumentStore, Expect, ReaderFilter, StoreError};

const NS: &str = "ideas";
const AT: &str = "2026-11-11T10:00:00Z";

fn decl() -> Result<RecordDecl, String> {
    let decl = RecordDecl {
        kind: "note".to_owned(),
        standing: false,
        text: vec![Pointer::parse("/text").ctx("pointer")?],
        keys: vec![
            Pointer::parse("/bed").ctx("pointer")?,
            Pointer::parse("/tags").ctx("pointer")?,
        ],
        matched: None,
    };
    decl.check().ctx("decl.check")?;
    Ok(decl)
}

fn note(text: &str, bed: &str, tags: &[&str]) -> Value {
    json!({ "text": text, "bed": bed, "tags": tags })
}

fn view() -> StandingView {
    StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: Vec::new(),
        admit: vec![Standing::Unverified, Standing::Attested, Standing::Affirmed],
        levels: Vec::new(),
    }
}

fn put(
    d: &dyn DocumentStore,
    decl: &RecordDecl,
    id: &str,
    body: Value,
    access: &[&str],
) -> Result<DeclaredPut, StoreError> {
    d.put_declared_record(
        NS,
        decl,
        id,
        body,
        samples::envelope(access, "lane", AT),
        Expect::Any,
        LaneWrite::default(),
        &writer(),
    )
}

pub(super) fn access_is_kept(env: &Env<'_>) -> CaseResult {
    let Some((fresh, _)) = lane(env)? else {
        return skip(NO_LANE);
    };
    let d = &*fresh.stores.documents;
    let decl = decl()?;
    let first = put(
        d,
        &decl,
        "a",
        note("Prune roses in late winter.", "north", &[]),
        &["space"],
    )
    .ctx("the first put")?;
    // A later put never changes who reads a declared record, whatever its envelope says.
    put(
        d,
        &decl,
        "a",
        note("Prune roses before the buds swell.", "east", &[]),
        &["group:growers"],
    )
    .ctx("a later put")?;
    let got = d
        .read_record(NS, &decl, "a", &view(), &everyone())
        .ctx("read")?
        .ok_or("the record left its first readers")?;
    ensure_eq(
        got.record.envelope.access.clone(),
        vec!["space".to_owned()],
        "the stored envelope carries the stored access set",
    )?;
    ensure_eq(
        got.record.body["bed"].clone(),
        json!("east"),
        "the body is the later one",
    )?;
    ensure_eq(got.created_at.as_str(), AT, "the first put's time is kept")?;
    ensure(
        d.read_record(NS, &decl, "a", &view(), &reader(&["group:growers"]))
            .ctx("read")?
            .is_none(),
        "the later envelope's readers gained nothing",
    )?;
    // To a writer who may not read it the id is taken, and nothing more is said.
    let outsider = reader(&["group:other"]);
    let refused = d.put_declared_record(
        NS,
        &decl,
        "a",
        note("Roses want sun.", "north", &[]),
        samples::envelope(&["group:other"], "lane", AT),
        Expect::Any,
        LaneWrite::default(),
        &outsider,
    );
    ensure_eq(
        refused.err(),
        Some(StoreError::Conflict { current: None }),
        "an existing record the writer may not read",
    )?;
    // `expect` is a compare-and-set against the stored content hash.
    let absent = d.put_declared_record(
        NS,
        &decl,
        "a",
        note("Roses want sun.", "north", &[]),
        samples::envelope(&["space"], "lane", AT),
        Expect::Absent,
        LaneWrite::default(),
        &writer(),
    );
    expect_err(absent, "Absent against a stored record", conflict)?;
    let stale_hash = d.put_declared_record(
        NS,
        &decl,
        "a",
        note("Roses want sun.", "north", &[]),
        samples::envelope(&["space"], "lane", AT),
        Expect::Hash(first.meta.content_hash),
        LaneWrite::default(),
        &writer(),
    );
    expect_err(stale_hash, "an earlier version's hash", conflict)?;
    ensure_eq(d.head().ctx("head")?, 2, "refused puts took no revision")?;
    pass()
}

pub(super) fn expect_rev_declared(env: &Env<'_>) -> CaseResult {
    let Some((fresh, _)) = lane(env)? else {
        return skip(NO_LANE);
    };
    let d = &*fresh.stores.documents;
    let decl = decl()?;
    let absent_rev = d.put_declared_record(
        NS,
        &decl,
        "a",
        note("Prune roses in late winter.", "north", &[]),
        samples::envelope(&["space"], "lane", AT),
        Expect::Rev(1),
        LaneWrite::default(),
        &writer(),
    );
    ensure_eq(
        absent_rev.err(),
        Some(StoreError::Conflict { current: None }),
        "Expect::Rev against an absent declared record",
    )?;
    ensure_eq(
        d.head().ctx("head")?,
        0,
        "absent Rev conflict writes nothing",
    )?;
    let first = put(
        d,
        &decl,
        "a",
        note("Prune roses in late winter.", "north", &[]),
        &["space"],
    )
    .ctx("first put")?;
    ensure_eq(first.meta.rev, 1, "first rev")?;
    ensure_eq(d.head().ctx("head")?, 1, "head after first put")?;
    let second = put(
        d,
        &decl,
        "a",
        note("Prune roses before the buds swell.", "east", &[]),
        &["space"],
    )
    .ctx("second put")?;
    ensure_eq(second.meta.rev, 2, "second rev")?;
    ensure_eq(d.head().ctx("head")?, 2, "head after second put")?;
    let stale_rev = d.put_declared_record(
        NS,
        &decl,
        "a",
        note("Roses want sun.", "north", &[]),
        samples::envelope(&["space"], "lane", AT),
        Expect::Rev(first.meta.rev),
        LaneWrite::default(),
        &writer(),
    );
    expect_err(
        stale_rev,
        "an earlier version's rev",
        |e| matches!(e, StoreError::Conflict { current: Some(c) } if c == "2"),
    )?;
    let unreadable_rev = d.put_declared_record(
        NS,
        &decl,
        "a",
        note("Roses want sun.", "north", &[]),
        samples::envelope(&["space"], "lane", AT),
        Expect::Rev(second.meta.rev),
        LaneWrite::default(),
        &reader(&["group:other"]),
    );
    ensure_eq(
        unreadable_rev.err(),
        Some(StoreError::Conflict { current: None }),
        "Expect::Rev on an unreadable declared record must not reveal its rev",
    )?;
    ensure_eq(d.head().ctx("head")?, 2, "refused puts took no revision")?;
    let rev_ok = d
        .put_declared_record(
            NS,
            &decl,
            "a",
            note("Roses want sun.", "north", &["garden"]),
            samples::envelope(&["space"], "lane", AT),
            Expect::Rev(second.meta.rev),
            LaneWrite::default(),
            &writer(),
        )
        .ctx("matching Expect::Rev on declared record")?;
    ensure_eq(rev_ok.meta.rev, 3, "matching Expect::Rev takes next rev")?;
    ensure_eq(d.head().ctx("head")?, 3, "head after matching Expect::Rev")?;
    pass()
}

/// D169 (#3417): a newly put declared record inherits the meet of its `inherit_access_from`
/// targets' stored access sets rather than taking the envelope's default access; missing and
/// unreadable targets refuse uniformly; disjoint non-space targets fall back to the writer's
/// principal; updates keep the existing record's stored access set.
pub(super) fn inherits_access(env: &Env<'_>) -> CaseResult {
    let Some((fresh, _)) = lane(env)? else {
        return skip(NO_LANE);
    };
    let d = fresh.stores.documents.as_ref();
    let decl = decl()?;
    let ada = reader(&["space", "principal:agent:ada", "group:a", "group:b"]);
    let bo = reader(&["space", "principal:agent:bo"]);
    let read = view();

    let put_as = |id: &str,
                  access: &[&str],
                  principal: &str,
                  targets: Vec<RecordRef>,
                  writer_filter: &ReaderFilter|
     -> Result<DeclaredPut, StoreError> {
        let mut env = samples::envelope(access, "inherit", AT);
        env.principal = Some(principal.to_owned());
        d.put_declared_record(
            NS,
            &decl,
            id,
            note("Mulch the roses.", "south", &["soil"]),
            env,
            Expect::Any,
            LaneWrite {
                inherit_access_from: targets,
                ..LaneWrite::default()
            },
            writer_filter,
        )
    };

    // Seed private, space, and two group-scoped targets readable by ada.
    put_as("priv", &["principal:agent:ada"], "agent:ada", vec![], &ada).ctx("private target")?;
    put_as("pub", &["space"], "agent:ada", vec![], &ada).ctx("space target")?;
    put_as("ga", &["group:a"], "agent:ada", vec![], &ada).ctx("group a target")?;
    put_as("gb", &["group:b"], "agent:ada", vec![], &ada).ctx("group b target")?;

    // 1. Single private target overrides default `space` access.
    let child = put_as(
        "child-priv",
        &["space"],
        "agent:ada",
        vec![RecordRef::new("note", "priv")],
        &ada,
    )
    .ctx("single private target")?;
    ensure_eq(
        child.access,
        vec!["principal:agent:ada".to_owned()],
        "single private target narrows default space access",
    )?;
    ensure(
        d.read_record(NS, &decl, "child-priv", &read, &bo)
            .ctx("bo reads child-priv")?
            .is_none(),
        "bo cannot read record inheriting from ada's private target",
    )?;
    let stored = d
        .read_record(NS, &decl, "child-priv", &read, &ada)
        .ctx("ada reads child-priv")?
        .ok_or("ada must read child-priv")?;
    ensure_eq(
        stored.record.envelope.access,
        vec!["principal:agent:ada".to_owned()],
        "stored envelope carries inherited access",
    )?;

    // 2. Multi-target meet: space ∩ private = private; space ∩ space = space.
    let mixed = put_as(
        "child-mixed",
        &["space"],
        "agent:ada",
        vec![
            RecordRef::new("note", "pub"),
            RecordRef::new("note", "priv"),
        ],
        &ada,
    )
    .ctx("space and private meet")?;
    ensure_eq(
        mixed.access,
        vec!["principal:agent:ada".to_owned()],
        "meet of space and private is private",
    )?;
    let shared = put_as(
        "child-space",
        &["principal:agent:ada"],
        "agent:ada",
        vec![RecordRef::new("note", "pub")],
        &ada,
    )
    .ctx("space target overrides private default")?;
    ensure_eq(
        shared.access,
        vec!["space".to_owned()],
        "inheriting from space target yields space access",
    )?;
    ensure(
        d.read_record(NS, &decl, "child-space", &read, &bo)
            .ctx("bo reads child-space")?
            .is_some(),
        "bo can read record inheriting from space target",
    )?;

    // 3. Disjoint non-space targets fall back to writer's effective principal.
    let disjoint = put_as(
        "child-disjoint",
        &["space"],
        "agent:ada",
        vec![RecordRef::new("note", "ga"), RecordRef::new("note", "gb")],
        &ada,
    )
    .ctx("disjoint group targets")?;
    ensure_eq(
        disjoint.access,
        vec!["principal:agent:ada".to_owned()],
        "empty meet across disjoint groups falls back to writer principal",
    )?;

    // 4. Missing and unreadable targets refuse uniformly (no existence oracle).
    // `ideas-import` (`endpoints/umbel/plugins/ideas/src/archive.rs`, #5555, #5626) decides that a
    // record is waiting for its parent when the host's `RECORD_ACCESS_TARGET_INVALID` refusal
    // (formatted from `StoreError::AccessTargetInvalid`) contains `"does not exist"`. Missing and
    // unreadable parents must keep that wording and answer identically (#3417), while other
    // `AccessTargetInvalid` refusals (such as a malformed target id) must not carry those words.
    let head_before = d.head().ctx("head before refused parent puts")?;
    let missing = put_as(
        "bad-missing",
        &["space"],
        "agent:bo",
        vec![RecordRef::new("note", "does-not-exist")],
        &bo,
    )
    .err()
    .ok_or("missing target must be refused")?;
    let unreadable = put_as(
        "bad-unreadable",
        &["space"],
        "agent:bo",
        vec![RecordRef::new("note", "priv")],
        &bo,
    )
    .err()
    .ok_or("unreadable target must be refused")?;
    match (&missing, &unreadable) {
        (StoreError::AccessTargetInvalid(a), StoreError::AccessTargetInvalid(b)) => {
            // Differing target ids ("does-not-exist" vs "priv") make equality also catch any
            // refusal that interpolates the target id.
            ensure_eq(a, b, "missing and unreadable targets report the same error")?;
            ensure(
                a.contains("does not exist") && missing.to_string().contains("does not exist"),
                &format!(
                    "missing/unreadable parent refusal must contain \"does not exist\" for ideas-import: {missing}"
                ),
            )?;
        }
        other => {
            return Err(format!(
                "expected AccessTargetInvalid for missing and unreadable targets, got {other:?}"
            ));
        }
    }
    let put_absent_as = |id: &str, targets: Vec<RecordRef>| -> Result<DeclaredPut, StoreError> {
        let mut env = samples::envelope(&["space"], "inherit", AT);
        env.principal = Some("agent:bo".to_owned());
        d.put_declared_record(
            NS,
            &decl,
            id,
            note("Mulch the roses.", "south", &["soil"]),
            env,
            Expect::Absent,
            LaneWrite {
                inherit_access_from: targets,
                ..LaneWrite::default()
            },
            &bo,
        )
    };
    let absent_missing = put_absent_as(
        "bad-absent-missing",
        vec![
            RecordRef::new("note", "pub"),
            RecordRef::new("note", "never-written"),
        ],
    )
    .err()
    .ok_or("Expect::Absent with missing parent must be refused")?;
    let absent_unreadable = put_absent_as(
        "bad-absent-unreadable",
        vec![
            RecordRef::new("note", "pub"),
            RecordRef::new("note", "priv"),
        ],
    )
    .err()
    .ok_or("Expect::Absent with unreadable parent must be refused")?;
    ensure_eq(
        &absent_missing,
        &absent_unreadable,
        "Expect::Absent missing and unreadable parents report the same error",
    )?;
    ensure_eq(
        &absent_missing,
        &missing,
        "Expect::Absent and Expect::Any missing-parent refusals match",
    )?;
    let malformed = put_absent_as("bad-malformed", vec![RecordRef::new("note", "")])
        .err()
        .ok_or("malformed parent target must be refused")?;
    match &malformed {
        StoreError::AccessTargetInvalid(rule) => {
            ensure(
                !rule.contains("does not exist")
                    && !malformed.to_string().contains("does not exist"),
                &format!(
                    "malformed parent refusal must not contain \"does not exist\": {malformed}"
                ),
            )?;
        }
        other => {
            return Err(format!(
                "expected AccessTargetInvalid for malformed parent target, got {other:?}"
            ));
        }
    }
    ensure_eq(
        d.head().ctx("head after refused parent puts")?,
        head_before,
        "refused parent puts took no revision",
    )?;
    let both = reader(&["space", "principal:agent:ada", "principal:agent:bo"]);
    for id in [
        "bad-missing",
        "bad-unreadable",
        "bad-absent-missing",
        "bad-absent-unreadable",
        "bad-malformed",
    ] {
        ensure(
            d.read_record(NS, &decl, id, &read, &both)
                .ctx("reading refused record")?
                .is_none(),
            &format!("refused record `{id}` was not written"),
        )?;
    }

    // 5. Updating an existing record preserves its stored access set.
    let updated = put_as(
        "child-priv",
        &["space"],
        "agent:ada",
        vec![RecordRef::new("note", "pub")],
        &ada,
    )
    .ctx("update keeps stored access")?;
    ensure_eq(
        updated.access,
        vec!["principal:agent:ada".to_owned()],
        "updating an existing record keeps its stored access set",
    )?;
    pass()
}
