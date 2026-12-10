//! Group `envelope`: the refusals of section 2.1, on every write path, version 5 alone (D259),
//! and the assurances a confirmation written from now on carries: every level, `local` (the Ideas
//! host-review specification, section 6.4) and `declared` with its evidence (the auth profiles
//! specification, 6.3) among them.

use serde_json::json;

use super::{CaseResult, Ctx, Env, ensure_eq, everyone, expect_err, invalid, pass, samples};
use crate::{
    Assurance, Authority, Confirmation, DocumentStore, Envelope, Evidence, Expect, Origin, Source,
};

pub(super) const CASES: &[(&str, super::CaseFn)] = &[
    ("origin_unspecified_is_refused", unspecified),
    ("missing_access_or_sensitivity_is_refused", missing),
    ("malformed_values_are_refused", malformed),
    ("reserved_fields_do_not_parse", reserved),
    ("every_assurance_is_written_in_version_5", local_assurance),
    (
        "a_written_confirmation_needs_a_valid_assurance",
        declared_assurance,
    ),
];

fn base() -> Envelope {
    samples::envelope(&["space"], "t", "2026-11-02T10:00:00.000Z")
}

/// Every refusal must hold on all three write paths and leave the store untouched.
fn refused(
    d: &dyn DocumentStore,
    mutate: impl Fn(&mut Envelope),
    what: &str,
) -> Result<(), String> {
    let mut doc = samples::document("a/doc", &["space"], "x", "t");
    mutate(&mut doc.envelope);
    expect_err(
        d.put_document(doc, Expect::Any),
        &format!("put_document with {what}"),
        invalid,
    )?;
    let mut e = base();
    mutate(&mut e);
    expect_err(
        d.put_record("k", "sync", "r", json!({}), e.clone(), Expect::Any),
        &format!("put_record with {what}"),
        invalid,
    )?;
    d.put_document(
        samples::document("a/seed", &["space"], "x", "t"),
        Expect::Any,
    )
    .ctx("seed")?;
    let before = d.head().ctx("head")?;
    expect_err(
        d.delete_document("a/seed", Expect::Any, e),
        &format!("delete_document with {what}"),
        invalid,
    )?;
    ensure_eq(
        d.head().ctx("head")?,
        before,
        &format!("{what} took a revision"),
    )?;
    // Leave the store as it was found for the next refusal.
    d.delete_document("a/seed", Expect::Any, base())
        .ctx("unseed")?;
    Ok(())
}

fn unspecified(env: &Env<'_>) -> CaseResult {
    let s = env.fresh()?;
    refused(
        &*s.stores.documents,
        |e| e.origin = Origin::Unspecified,
        "origin `unspecified`",
    )?;
    pass()
}

fn missing(env: &Env<'_>) -> CaseResult {
    let s = env.fresh()?;
    let d = &*s.stores.documents;
    refused(d, |e| e.access.clear(), "no access")?;
    refused(d, |e| e.sensitivity = None, "no sensitivity")?;
    pass()
}

fn malformed(env: &Env<'_>) -> CaseResult {
    let s = env.fresh()?;
    let d = &*s.stores.documents;
    refused(
        d,
        |e| e.access = vec!["everybody".to_owned()],
        "an access token that is not a token",
    )?;
    refused(d, |e| e.version = 4, "the retired version 4")?;
    refused(d, |e| e.version = 6, "version 6")?;
    refused(d, |e| e.space = "other".to_owned(), "another space")?;
    refused(
        d,
        |e| e.principal = Some("robot:x".to_owned()),
        "a principal of an unknown kind",
    )?;
    refused(d, |e| e.confidence = Some(1.5), "confidence above 1")?;
    refused(
        d,
        |e| e.content_hash = Some("md5:abc".to_owned()),
        "a content hash that is not sha256",
    )?;
    refused(
        d,
        |e| {
            e.sources = Some(
                (0..65)
                    .map(|n| Source {
                        resource: format!("/r{n}"),
                        id: None,
                        title: None,
                        author: None,
                        last_modified: None,
                    })
                    .collect(),
            )
        },
        "65 sources",
    )?;
    pass()
}

fn reserved(_: &Env<'_>) -> CaseResult {
    for field in ["tenant", "surprise"] {
        let mut value = serde_json::to_value(base()).map_err(|e| e.to_string())?;
        value[field] = json!("x");
        expect_err(
            Envelope::from_value(value),
            &format!("the reserved field `{field}`"),
            invalid,
        )?;
    }
    pass()
}

/// An envelope whose confirmation was proven by `assurance`.
fn confirmed(assurance: Option<Assurance>) -> Envelope {
    let mut e = base();
    e.authority = Some(Authority::Person.as_str().to_owned());
    e.confirmation = Some(Confirmation {
        by: "human:local".to_owned(),
        at: "2026-11-02T10:00:00.000Z".to_owned(),
        prior_authority: Authority::Agent,
        assurance,
    });
    e.delegation_chain = Some(Vec::new());
    e
}

fn local_assurance(env: &Env<'_>) -> CaseResult {
    let s = env.fresh()?;
    let d = &*s.stores.documents;
    // Each assurance is stored in version 5 and read back as it was written.
    for (id, assurance) in [
        ("local", Assurance::local()),
        ("terminal", Assurance::terminal()),
        ("declared", declared()),
    ] {
        let envelope = confirmed(Some(assurance));
        d.put_record(
            "suite",
            "confirmed",
            id,
            json!({ "note": "mulch before the frost" }),
            envelope.clone(),
            Expect::Absent,
        )
        .ctx(&format!("put_record with a {id} assurance"))?;
        let got = d
            .get_record("suite", "confirmed", id, &everyone())
            .ctx("get_record")?
            .ok_or("the confirmed record is not readable")?;
        ensure_eq(
            got.envelope,
            envelope,
            &format!("the {id} envelope reads back"),
        )?;
    }
    pass()
}

/// A login a declared rule proved (the auth profiles specification, 6.3).
fn declared() -> Assurance {
    Assurance::declared(
        "work",
        "2026-11-02T09:59:00Z",
        "c1",
        Evidence {
            rule: "entra-passkey".to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned(), "mfa".to_owned()],
        },
    )
}

fn declared_assurance(env: &Env<'_>) -> CaseResult {
    let s = env.fresh()?;
    let d = &*s.stores.documents;
    // A confirmation written from now on records how its person was proven: one without an
    // assurance (as envelope version 2 wrote them) is read as written, never written anew.
    refused(
        d,
        |e| *e = confirmed(None),
        "a confirmation without assurance",
    )?;
    // A declared assurance carries its evidence, and a verified one never does.
    refused(
        d,
        |e| {
            let mut bare = declared();
            bare.evidence = None;
            *e = confirmed(Some(bare));
        },
        "a declared assurance without evidence",
    )?;
    refused(
        d,
        |e| {
            let evidence = declared().evidence;
            let mut verified = Assurance::verified("work", "2026-11-02T09:59:00Z", "phr");
            verified.evidence = evidence;
            *e = confirmed(Some(verified));
        },
        "a verified assurance with evidence",
    )?;
    // An open authority, as envelope version 1 held, is never written anew.
    refused(
        d,
        |e| e.authority = Some("handbook".to_owned()),
        "an open authority",
    )?;
    pass()
}
