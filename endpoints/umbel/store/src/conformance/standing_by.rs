//! The standing group's case for `unmark_document_own_by` (#3406), added with suite version 5
//! (#4543) in a file of its own because `standing.rs` is held at its frozen size.

use super::lane::{AT, NO_LANE};
use super::standing::DECIDED_AT;
use super::{CaseResult, Ctx, Env, ensure_eq, pass, reader, samples, skip};
use crate::lane::{OwnMark, StandingView};
use crate::{Assurance, ChangeKind, Expect};

/// Suite v5 (#3406, #4543): `unmark_document_own_by` records the explicit effective principal on
/// the standing change even when the reader carries another principal token that sorts earlier.
pub(super) fn unmark_by(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    if f.stores.lane.is_none() {
        return skip(NO_LANE);
    }
    let d = &*f.stores.documents;
    let doc = samples::document("notes/owned", &["space"], "body", "tr-doc");
    let hash = doc.content_hash.clone();
    d.put_document(doc, Expect::Absent).ctx("put_document")?;
    let multi = reader(&["space", "principal:agent:aaa", "principal:human:zzz"]);
    d.mark_document_own(
        OwnMark {
            doc: "notes/owned".to_owned(),
            doc_hash: hash,
            speaker: None,
            by: "human:zzz".to_owned(),
            at: AT.to_owned(),
            assurance: Assurance::terminal(),
            trace_id: Some("tr-mark".to_owned()),
        },
        &multi,
    )
    .ctx("mark_document_own")?;
    let rev = d
        .unmark_document_own_by(
            "notes/owned",
            DECIDED_AT,
            Some("tr-unmark"),
            Some("human:zzz"),
            &multi,
        )
        .ctx("unmark_document_own_by")?;
    let changes = d.changes(0, 100, &multi, None).ctx("changes")?;
    let change = changes
        .iter()
        .find(|c| c.rev == rev)
        .ok_or("the unmark standing change is missing")?;
    ensure_eq(
        change.kind,
        ChangeKind::Standing,
        "the unmark writes a standing change",
    )?;
    ensure_eq(
        change.principal.as_deref(),
        Some("human:zzz"),
        "the explicit effective principal is recorded, not the lexicographically first token",
    )?;
    ensure_eq(
        change.trace_id.as_deref(),
        Some("tr-unmark"),
        "the unmark trace id is kept",
    )?;
    let view = StandingView {
        person: vec!["human:zzz".to_owned()],
        own: Vec::new(),
        command_writable: Vec::new(),
        admit: Vec::new(),
        levels: Vec::new(),
    };
    ensure_eq(
        d.document_own("notes/owned", &view, &multi)
            .ctx("document_own")?,
        None,
        "the document is no longer marked",
    )?;
    pass()
}
