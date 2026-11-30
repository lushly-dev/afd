//! `spec/vectors/output-schema.json`: the CommandResult envelope a command tool advertises as its
//! top-level `outputSchema` (`spec/command-metadata.md`, "Structured results").

use afd::commands::command_result_output_schema;

mod spec_vectors;

#[test]
fn every_envelope_matches_typescript() {
    let vectors = spec_vectors::load("output-schema.json");
    let cases = spec_vectors::cases(&vectors, &["cases"]);
    assert_eq!(cases.len(), 11);
    for case in cases {
        assert_eq!(
            command_result_output_schema(&case["dataSchema"]),
            case["outputSchema"],
            "{}",
            case["description"]
        );
    }
}
