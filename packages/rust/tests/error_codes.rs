//! `afd::error_codes`, `afd::ERROR_CODE_CATALOG` and `afd::HOST_ERROR_CODE_PREFIX` match the
//! shared catalog in `spec/vectors/error-codes.json` (`spec/error-codes.md`).

use std::collections::HashMap;
use std::path::PathBuf;

use afd::{
    not_found_error, rate_limit_error, timeout_error, validation_error, ERROR_CODE_CATALOG,
    HOST_ERROR_CODE_PREFIX,
};

#[test]
fn error_codes_match_the_shared_catalog() {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors/error-codes.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    let vector: serde_json::Value = serde_json::from_str(&text).expect("valid JSON");
    let entries = vector["codes"].as_array().expect("codes array");
    let expected_codes: Vec<&str> = entries
        .iter()
        .map(|entry| entry["code"].as_str().expect("string code"))
        .collect();
    // `scripts/generate-error-codes.mjs` writes `error_codes` and `ERROR_CODE_CATALOG` together,
    // and every catalog entry names its constant (`error_codes::X`), so a constant missing from
    // `error_codes` fails to compile and a wrong value or order fails this comparison.
    let catalog: Vec<&str> = ERROR_CODE_CATALOG.iter().map(|info| info.code).collect();
    assert_eq!(catalog.as_slice(), expected_codes.as_slice());

    // Check every entry's `{ code, retryable, profile }`.
    assert_eq!(ERROR_CODE_CATALOG.len(), entries.len());
    let mut by_code = HashMap::new();
    for (actual, expected) in ERROR_CODE_CATALOG.iter().zip(entries.iter()) {
        let code = expected["code"].as_str().expect("code");
        let retryable = match &expected["retryable"] {
            serde_json::Value::Bool(value) => Some(*value),
            serde_json::Value::String(value) if value == "varies" => None,
            other => panic!("unexpected retryable for {code}: {other}"),
        };
        let profile = expected["profile"].as_str().expect("profile");
        assert_eq!(actual.code, code);
        assert_eq!(actual.retryable, retryable, "retryable for {code}");
        assert_eq!(actual.profile, profile, "profile for {code}");
        by_code.insert(code, retryable);
    }

    // Reserved host prefix.
    assert_eq!(
        HOST_ERROR_CODE_PREFIX,
        vector["hostPrefix"].as_str().expect("hostPrefix")
    );
    for code in &expected_codes {
        assert!(
            !code.starts_with(HOST_ERROR_CODE_PREFIX),
            "catalog code {code} must not use reserved host prefix {HOST_ERROR_CODE_PREFIX}"
        );
    }

    // Core helpers match the catalog retryability.
    assert_eq!(
        validation_error("bad", None).retryable,
        by_code["VALIDATION_ERROR"]
    );
    assert_eq!(not_found_error("Doc", "1").retryable, by_code["NOT_FOUND"]);
    assert_eq!(
        rate_limit_error(Some(10)).retryable,
        by_code["RATE_LIMITED"]
    );
    assert_eq!(timeout_error("op", 100).retryable, by_code["TIMEOUT"]);
}
