//! A byte order mark in frontmatter gives one reason whichever reader refuses it, as the other
//! three languages' readers do (`spec/mcp-resources.md`, S2; #4118).
#![cfg(feature = "frontmatter")]

use afd::frontmatter::{parse, FrontmatterError};

#[test]
fn a_mark_the_parser_refuses_gives_the_shared_reason() {
    // In a comment before the document: `saphyr-parser` refuses it before the reader's own check.
    let refused = parse("---\n%YAML 1.2 # x\u{feff}\n--- \na: b\n---\n");
    assert_eq!(
        refused,
        Err(FrontmatterError::Syntax {
            line: 2,
            column: 14,
            message:
                "a byte order mark is not allowed in YAML except inside a quoted scalar or at \
                      the start of a line outside the document"
                    .to_owned(),
        })
    );
}
