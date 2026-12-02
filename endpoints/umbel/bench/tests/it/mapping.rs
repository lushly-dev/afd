//! The `memory-recall` mapping, on invented sessions: parts, dates, labels, capture calls, the
//! query and the collapse of hits to sessions.

use serde_json::{Value, json};
use umbel_bench::longmemeval::Turn;
use umbel_bench::mapping::{
    CALL_BYTES, CALL_ENTRIES, HARNESS, Part, QUERY_TERMS, RECALL_LIMIT, RecordSessions, SessionRef,
    capture_calls, collapse, query_terms, recall_input, receipt_records, session_label,
    split_session, started_at,
};

/// `memory-recall`'s query limit in characters (`MAX_MEMORY_QUERY_CHARS` in umbel-store).
const QUERY_CHARS_LIMIT: usize = 1024;

fn turn(role: &str, content: &str) -> Turn {
    Turn {
        role: role.to_owned(),
        content: content.to_owned(),
        has_answer: None,
    }
}

const AT: SessionRef<'static> = SessionRef {
    question: "q-invented",
    position: 7,
    session: "sess_A1",
    date: "2001/02/03 (Sat) 04:05",
};

#[test]
fn a_short_session_is_one_part_of_its_turns_in_order() {
    let turns = [
        turn("user", "I painted the shed teal."),
        turn("assistant", "Teal suits a shed."),
    ];
    let parts = split_session(&turns, 1024);
    assert_eq!(parts.turns_cut, 0);
    assert_eq!(
        parts.parts,
        vec![Part {
            text: "user: I painted the shed teal.\n\nassistant: Teal suits a shed.".to_owned(),
            turns: [0, 1],
        }]
    );
}

#[test]
fn parts_break_at_turn_boundaries_under_the_cap() {
    let turns: Vec<Turn> = (0..6)
        .map(|n| turn("user", &format!("{n}{}", "x".repeat(29))))
        .collect();
    // Each line is "user: " and 30 bytes, 36 bytes; two lines and a blank line are 74.
    let parts = split_session(&turns, 80);
    assert_eq!(parts.turns_cut, 0);
    let ranges: Vec<[usize; 2]> = parts.parts.iter().map(|part| part.turns).collect();
    assert_eq!(ranges, vec![[0, 1], [2, 3], [4, 5]]);
    for part in &parts.parts {
        assert!(part.text.len() <= 80);
        assert!(part.text.starts_with("user: "), "a part starts at a turn");
    }
    let rejoined: Vec<String> = parts.parts.iter().map(|p| p.text.clone()).collect();
    let expected: Vec<String> = turns
        .iter()
        .map(|t| format!("user: {}", t.content))
        .collect();
    assert_eq!(rejoined.join("\n\n"), expected.join("\n\n"), "nothing lost");
}

#[test]
fn a_turn_longer_than_a_part_is_cut_at_character_boundaries_and_counted() {
    // Multi-byte characters, so a cut at a byte count would split one.
    let long = "é".repeat(100);
    let turns = [
        turn("user", "short"),
        turn("assistant", &long),
        turn("user", "after"),
    ];
    let parts = split_session(&turns, 64);
    assert_eq!(parts.turns_cut, 1);
    assert_eq!(parts.parts[0].turns, [0, 0]);
    let cut: Vec<&Part> = parts
        .parts
        .iter()
        .filter(|part| part.turns == [1, 1])
        .collect();
    assert!(cut.len() >= 2, "{cut:?}");
    let whole: String = cut.iter().map(|part| part.text.as_str()).collect();
    assert_eq!(whole, format!("assistant: {long}"));
    assert!(cut.iter().all(|part| part.text.len() <= 64));
    assert_eq!(parts.parts.last().unwrap().turns, [2, 2]);
}

#[test]
fn a_session_with_no_turns_has_no_part() {
    assert!(split_session(&[], 1024).parts.is_empty());
}

#[test]
fn a_haystack_date_becomes_rfc_3339_in_utc() {
    assert_eq!(
        started_at("2023/05/20 (Sat) 02:21").unwrap(),
        "2023-05-20T02:21:00Z"
    );
    for bad in [
        "2023-05-20 (Sat) 02:21",
        "2023/05/20 02:21",
        "2023/13/20 (Sat) 02:21",
        "2023/05/20 (Sat) 24:00",
        "2023/5/20 (Sat) 02:21",
        "",
    ] {
        assert_eq!(
            started_at(bad).unwrap_err().code,
            "DATASET_INVALID",
            "{bad}"
        );
    }
}

#[test]
fn a_session_id_outside_the_label_pattern_becomes_a_digest() {
    assert_eq!(session_label("sharegpt_Ab1.x-0"), "sharegpt_Ab1.x-0");
    for odd in ["has space", "_leading", "", &"x".repeat(129)] {
        let label = session_label(odd);
        assert!(
            label.starts_with("d-") && label.len() == 34,
            "{odd} → {label}"
        );
    }
    assert_ne!(session_label("a b"), session_label("a c"));
}

#[test]
fn one_session_is_one_capture_call_of_contract_version_1() {
    let parts = vec![
        Part {
            text: "user: one".to_owned(),
            turns: [0, 0],
        },
        Part {
            text: "assistant: two".to_owned(),
            turns: [1, 1],
        },
    ];
    let calls = capture_calls(AT, &parts).unwrap();
    assert_eq!(calls.len(), 1);
    let call = &calls[0];
    assert_eq!(call["version"], 1);
    assert_eq!(call["harness"], json!({ "name": HARNESS }));
    assert_eq!(call["event"], "manual");
    assert_eq!(call["session"], "sess_A1");
    assert!(call.get("share").is_none() && call.get("project").is_none());
    // The session's position is in the key: 13 haystacks repeat a session id.
    assert_eq!(call["idempotencyKey"], "bench:q-invented:7:sess_A1:c0");
    let episodes = call["episodes"].as_array().unwrap();
    assert_eq!(episodes.len(), 2);
    assert_eq!(episodes[0]["startedAt"], "2001-02-03T04:05:00Z");
    assert_eq!(episodes[1]["part"], 1);
    assert_eq!(episodes[1]["turns"], json!([1, 1]));
    assert_eq!(episodes[1]["text"], "assistant: two");
    // The subject is indexed and ranked, so it never names the session: longmemeval_s's evidence
    // ids all start with `answer_`.
    for episode in episodes {
        assert_eq!(episode["subject"], "Haystack session");
        assert!(!episode["subject"].as_str().unwrap().contains("sess_A1"));
    }
}

#[test]
fn the_same_session_id_at_two_positions_gets_two_keys() {
    let parts = vec![Part {
        text: "user: one".to_owned(),
        turns: [0, 0],
    }];
    let first = capture_calls(AT, &parts).unwrap();
    let again = capture_calls(SessionRef { position: 8, ..AT }, &parts).unwrap();
    assert_ne!(first[0]["idempotencyKey"], again[0]["idempotencyKey"]);
}

#[test]
fn parts_past_the_call_caps_go_in_more_calls() {
    // Each part near 60 KiB: 17 of them pass 1 MiB.
    let big: Vec<Part> = (0..17)
        .map(|n| Part {
            text: "y".repeat(60 * 1024),
            turns: [n, n],
        })
        .collect();
    let calls = capture_calls(AT, &big).unwrap();
    assert!(calls.len() >= 2);
    for (index, call) in calls.iter().enumerate() {
        assert!(serde_json::to_vec(call).unwrap().len() <= CALL_BYTES);
        assert_eq!(
            call["idempotencyKey"],
            format!("bench:q-invented:7:sess_A1:c{index}")
        );
    }
    let parts: Vec<u64> = calls
        .iter()
        .flat_map(|call| call["episodes"].as_array().unwrap().clone())
        .map(|episode| episode["part"].as_u64().unwrap())
        .collect();
    assert_eq!(
        parts,
        (0..17).collect::<Vec<u64>>(),
        "every part, once, in order"
    );

    let many: Vec<Part> = (0..CALL_ENTRIES + 1)
        .map(|n| Part {
            text: "z".to_owned(),
            turns: [n, n],
        })
        .collect();
    let calls = capture_calls(AT, &many).unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["episodes"].as_array().unwrap().len(), CALL_ENTRIES);
}

#[test]
fn a_bad_date_refuses_the_capture() {
    let parts = vec![Part {
        text: "user: one".to_owned(),
        turns: [0, 0],
    }];
    let at = SessionRef {
        date: "yesterday",
        ..AT
    };
    assert_eq!(
        capture_calls(at, &parts).unwrap_err().code,
        "DATASET_INVALID"
    );
}

#[test]
fn the_query_is_the_questions_distinct_words_with_no_syntax() {
    let (query, truncated) =
        query_terms("What's the \"teal\" kettle's -price, +tax* and subject:colour? What?")
            .unwrap();
    assert!(!truncated);
    assert_eq!(query, "What s the teal kettle price tax and subject colour");
    // Few words, many characters: the character cap holds too.
    let wide: String = (0..20).map(|n| format!("{n}{} ", "w".repeat(99))).collect();
    let (query, truncated) = query_terms(&wide).unwrap();
    assert!(truncated);
    assert!(
        query.chars().count() <= QUERY_CHARS_LIMIT,
        "{}",
        query.len()
    );
    assert_eq!(query.split(' ').count(), 10);
    assert!(query_terms(&"x".repeat(QUERY_CHARS_LIMIT + 1)).is_none());
    // A word too long for the cap is skipped, not the end of the query.
    let opening = format!("{} kettle colour", "x".repeat(QUERY_CHARS_LIMIT + 1));
    assert_eq!(
        query_terms(&opening).unwrap(),
        ("kettle colour".to_owned(), true)
    );
    let long: String = (0..40).map(|n| format!("w{n} ")).collect();
    let (query, truncated) = query_terms(&long).unwrap();
    assert!(truncated);
    assert_eq!(query.split(' ').count(), QUERY_TERMS);
    assert!(query_terms("?! -- ...").is_none());
    assert_eq!(
        recall_input("teal"),
        json!({ "query": "teal", "limit": RECALL_LIMIT })
    );
    assert_eq!(RECALL_LIMIT, 20);
}

fn hits(ids: &[(&str, u64)]) -> Value {
    let hits: Vec<Value> = ids
        .iter()
        .map(|(id, rank)| json!({ "id": id, "rank": rank }))
        .collect();
    json!({ "hits": hits })
}

#[test]
fn hits_collapse_to_sessions_in_rank_order() {
    let mut records = RecordSessions::default();
    for record in receipt_records(&json!({ "records": ["m1", "m2"] })) {
        records.add(&record, "s-a");
    }
    records.add("m3", "s-b");
    // One text held by two sessions is one record.
    records.add("m4", "s-c");
    records.add("m4", "s-d");
    records.add("m4", "s-c");
    assert_eq!(records.get("m4").unwrap(), ["s-c", "s-d"]);

    // Out of order on the wire, and one id no capture returned.
    let data = hits(&[("m3", 2), ("m1", 1), ("m2", 3), ("m9", 4), ("m4", 5)]);
    let collapsed = collapse(&data, &records);
    assert_eq!(collapsed.sessions, ["s-a", "s-b", "s-c", "s-d"]);
    assert_eq!(collapsed.unmapped, 1);
    assert!(collapse(&json!({}), &records).sessions.is_empty());
}

#[test]
fn a_session_id_outside_the_label_pattern_never_reaches_the_call() {
    let odd = format!("odd id {}", "x".repeat(300));
    let parts = vec![Part {
        text: "user: one".to_owned(),
        turns: [0, 0],
    }];
    let at = SessionRef {
        session: &odd,
        ..AT
    };
    let call = &capture_calls(at, &parts).unwrap()[0];
    let label = session_label(&odd);
    assert_eq!(call["session"], label.as_str());
    let key = call["idempotencyKey"].as_str().unwrap();
    assert_eq!(key, format!("bench:q-invented:7:{label}:c0"));
    assert!(key.len() <= 256 && !key.contains("odd id"));
}
