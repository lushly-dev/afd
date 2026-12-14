//! An import refuses a document's `own` mark whose assurance the lane would refuse, a `declared`
//! one without its evidence, and writes nothing; with its evidence, the mark is restored
//! (#3818; the auth profiles specification, 6.3).

use serde_json::{Value, json};
use tempfile::tempdir;
use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::{Assurance, Backend, Evidence, Expect, ReaderFilter, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 5_000,
    }
}

fn declared(evidence: bool) -> Value {
    let mut value = serde_json::to_value(Assurance::declared(
        "work",
        "2026-12-02T08:00:00Z",
        "c1",
        Evidence {
            rule: "entra-passkey".to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned()],
        },
    ))
    .unwrap();
    if !evidence {
        value.as_object_mut().unwrap().remove("evidence");
    }
    value
}

/// The source's export, its one document carrying an `own` mark with `assurance`.
fn export_with_own(assurance: Value) -> Vec<ArchiveItem> {
    let dir = tempdir().unwrap();
    let space = EmbeddedBackend::new(dir.path(), opts())
        .open_space("main")
        .unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/owned", &["space"], "mine", "t"),
            Expect::Absent,
        )
        .unwrap();
    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
    for item in &mut items {
        if let ArchiveItem::Document { rev, own, .. } = item {
            *own = Some(json!({
                "docHash": "h",
                "speaker": null,
                "by": "ada",
                "at": "2026-12-02T08:00:00Z",
                "rev": *rev,
                "assurance": assurance.clone(),
                "traceId": null,
            }));
        }
    }
    items
}

/// Import `items` into a fresh space: the result, whether the document was written, and the
/// `own` mark a re-export of the space carries.
fn import(items: Vec<ArchiveItem>) -> (Result<(), StoreError>, bool, Option<Value>) {
    let dir = tempdir().unwrap();
    let space = EmbeddedBackend::new(dir.path(), opts())
        .provision_space("main")
        .unwrap();
    let result = space.admin.import(&mut items.into_iter().map(Ok));
    let written = space
        .documents
        .get_document("notes/owned", &ReaderFilter::tokens(["space"]).unwrap())
        .unwrap()
        .is_some();
    let mut own = None;
    space
        .admin
        .export(&mut |item| {
            if let ArchiveItem::Document {
                own: Some(mark), ..
            } = item
            {
                own = Some(mark);
            }
            Ok(())
        })
        .unwrap();
    (result, written, own)
}

#[test]
fn an_import_refuses_a_declared_own_mark_without_its_evidence() {
    let (result, written, own) = import(export_with_own(declared(false)));
    let err = result.unwrap_err();
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    assert!(
        err.to_string().contains("archived own `assurance`"),
        "{err}"
    );
    assert!(
        !written && own.is_none(),
        "a refused import wrote something"
    );

    let (result, written, own) = import(export_with_own(declared(true)));
    result.unwrap();
    assert!(written, "the import with evidence restored no document");
    assert_eq!(
        own.expect("the import with evidence restored no own mark")["assurance"],
        declared(true),
    );
}
