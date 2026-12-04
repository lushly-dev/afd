//! `umbel-bench`'s tests, one binary (gates.md: one `tests/it/main.rs` per crate). Every dataset
//! here is invented; no test reads or fetches a real one.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod ask;
mod end_to_end;
mod fused;
mod held_out_record;
mod ideas_mapping;
mod loader;
mod mapping;
mod no_store;
mod pair_loaders;
mod probes;
mod readme;
mod refusals;
mod run_checks;
mod scoring;
mod split_file;

use serde_json::{Value, json};

/// An invented LongMemEval-shaped question: `sessions` haystack sessions, the first of which holds
/// the evidence.
pub(crate) fn question(id: &str, question_type: &str, sessions: usize) -> Value {
    let ids: Vec<String> = (0..sessions).map(|n| format!("{id}-s{n}")).collect();
    let dates: Vec<String> = (0..sessions)
        .map(|n| format!("2001/01/{:02} (Mon) 10:00", n + 1))
        .collect();
    let haystack: Vec<Value> = (0..sessions)
        .map(|n| {
            json!([
                { "role": "user", "content": format!("invented question {n}"), "has_answer": n == 0 },
                { "role": "assistant", "content": format!("invented reply {n}") },
            ])
        })
        .collect();
    json!({
        "question_id": id,
        "question_type": question_type,
        "question": "What colour is the invented kettle?",
        "question_date": "2001/02/01 (Thu) 09:00",
        "answer": "teal",
        "answer_session_ids": [ids[0]],
        "haystack_dates": dates,
        "haystack_session_ids": ids,
        "haystack_sessions": haystack,
    })
}
