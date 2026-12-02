//! The LongMemEval loader, on invented questions.

use serde_json::json;
use umbel_bench::longmemeval::parse;

use crate::question;

fn bytes(value: &serde_json::Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

#[test]
fn reads_questions_numeric_answers_and_abstentions() {
    let mut numeric = question("q2", "multi-session", 2);
    numeric["answer"] = json!(3);
    let file = json!([
        question("q1", "single-session-user", 3),
        numeric,
        question("q3_abs", "multi-session", 1)
    ]);
    let questions = parse(&bytes(&file)).unwrap();
    assert_eq!(questions.len(), 3);
    assert_eq!(questions[0].haystack_sessions.len(), 3);
    assert_eq!(questions[0].haystack_sessions[0][0].has_answer, Some(true));
    assert_eq!(questions[0].haystack_sessions[0][1].has_answer, None);
    assert_eq!(questions[1].answer, "3");
    assert!(!questions[0].is_abstention());
    assert!(questions[2].is_abstention());
}

#[test]
fn a_haystack_may_repeat_a_session_id() {
    // The pinned release repeats a session id inside a few haystacks; the loader keeps them.
    let mut repeated = question("q1", "multi-session", 2);
    repeated["haystack_session_ids"] = json!(["q1-s0", "q1-s0"]);
    let questions = parse(&bytes(&json!([repeated]))).unwrap();
    assert_eq!(questions[0].haystack_session_ids, ["q1-s0", "q1-s0"]);
}

#[test]
fn refuses_a_repeated_question_id() {
    let file = json!([
        question("q1", "multi-session", 1),
        question("q1", "temporal-reasoning", 1)
    ]);
    let error = parse(&bytes(&file)).unwrap_err();
    assert_eq!(error.code, "DATASET_INVALID");
    assert!(error.message.contains("`q1`"), "{error}");
}

#[test]
fn refuses_haystack_lists_of_different_lengths() {
    let mut short = question("q1", "multi-session", 3);
    short["haystack_dates"] = json!(["2001/01/01 (Mon) 10:00"]);
    let error = parse(&bytes(&json!([short]))).unwrap_err();
    assert_eq!(error.code, "DATASET_INVALID");
    assert!(error.message.contains("1 dates"), "{error}");
}

#[test]
fn refuses_an_evidence_session_outside_the_haystack() {
    let mut stray = question("q1", "multi-session", 2);
    stray["answer_session_ids"] = json!(["elsewhere"]);
    let error = parse(&bytes(&json!([stray]))).unwrap_err();
    assert_eq!(error.code, "DATASET_INVALID");
    assert!(error.message.contains("`elsewhere`"), "{error}");
}

#[test]
fn refuses_a_file_of_another_shape() {
    let error = parse(br#"{"question_id": "q1"}"#).unwrap_err();
    assert_eq!(error.code, "DATASET_INVALID");
}
