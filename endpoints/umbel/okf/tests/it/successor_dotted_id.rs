//! A `superseded_by` that is a document id names that document, a dot in it included.

use umbel_okf::ingest::{Kind, document_id};
use umbel_okf::links::successor;

/// What `superseded_by: <the id of path>` in `handbook/old.md` names.
fn named(path: &str) -> (String, Option<String>) {
    let id = document_id("handbook", path, Kind::Markdown).expect("a document id");
    let found = successor(&id, "handbook/old", &["handbook".to_owned()]);
    (id, found)
}

#[test]
fn a_plain_document_id_names_its_document() {
    let (id, found) = named("release-2.md");
    assert_eq!(id, "handbook/release-2");
    assert_eq!(found, Some(id));
}

#[test]
fn a_document_id_with_a_dot_names_its_document() {
    let (id, found) = named("release-1.2.md");
    assert_eq!(id, "handbook/release-1.2");
    assert_eq!(found, Some(id), "the successor of handbook/old");
}

#[test]
fn a_dotted_relative_name_is_still_read_as_a_link() {
    // Only a value that starts with a collection is an id; a relative `.png` is another file.
    assert_eq!(
        successor("diagram.png", "handbook/old", &["handbook".to_owned()]),
        None
    );
    // The document itself is no successor, however its id is written.
    assert_eq!(
        successor("handbook/old", "handbook/old", &["handbook".to_owned()]),
        None
    );
    assert_eq!(
        successor(
            "handbook/release-1.2",
            "handbook/release-1.2",
            &["handbook".to_owned()]
        ),
        None
    );
}
