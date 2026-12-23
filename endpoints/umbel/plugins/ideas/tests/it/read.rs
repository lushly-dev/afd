//! `ideas-ask`, `ideas-find` and `ideas-open` (specification, sections 7.3 to 7.5): orders,
//! cursors, totals, filters, `found = 0`; `NOT_FOUND` alike for an idea that is absent and one
//! the caller may not read; and `pending` on every read.
use crate::support;
use serde_json::{Value, json};
use support::*;

fn ids(result: &Value) -> Vec<String> {
    data(result)["ideas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|idea| idea["id"].as_str().unwrap().to_owned())
        .collect()
}

/// Five ideas: two principles about water, a position about beds with a tag, an example the
/// agent said, and a question.
async fn garden(fx: &Fx) -> Vec<String> {
    let result = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [
                { "statement": "Water when the soil asks for it, not when the calendar says so.", "type": "principle", "said": "person" },
                { "statement": "Water deeply and rarely, so roots grow down.", "type": "principle", "said": "person" },
                { "statement": "Raised beds warm earlier in spring.", "type": "position", "tags": ["beds", "spring"], "said": "person" },
                { "statement": "The north bed flooded after the March storm.", "type": "example", "tags": ["beds"], "said": "agent" },
                { "statement": "Does mulch keep slugs away?", "type": "question" },
            ] }),
        )
        .await;
    ids(&result)
}

#[tokio::test]
async fn find_orders_by_recency_and_by_id_with_cursors_and_totals() {
    let fx = Fx::new();
    let captured = garden(&fx).await;
    let by_id = fx
        .agent("ideas-find", json!({ "order": "id", "limit": 2 }))
        .await;
    let d = data(&by_id);
    assert_eq!(d["total"], 5);
    let mut sorted = captured.clone();
    sorted.sort();
    assert_eq!(ids(&by_id), sorted[..2]);
    let next = d["next"].as_str().unwrap().to_owned();
    let page_two = fx
        .agent(
            "ideas-find",
            json!({ "order": "id", "limit": 2, "after": next }),
        )
        .await;
    assert_eq!(ids(&page_two), sorted[2..4]);
    // A cursor of another order is refused on `after`.
    let wrong = fx
        .agent("ideas-find", json!({ "order": "recent", "after": next }))
        .await;
    assert_eq!(code(&wrong), "VALIDATION_ERROR");
    assert_eq!(wrong["error"]["details"]["field"], "after");
    // Recent is the default, newest first; one call's ideas share a time, so by id within it.
    let recent = fx.agent("ideas-find", json!({})).await;
    assert_eq!(ids(&recent).len(), 5);
    assert_eq!(data(&recent)["total"], 5);
    // Without a total.
    let untotalled = fx.agent("ideas-find", json!({ "total": false })).await;
    assert!(data(&untotalled)["total"].is_null());
}

#[tokio::test]
async fn find_filters_by_type_tags_said_standing_state_and_text() {
    let fx = Fx::new();
    let captured = garden(&fx).await;
    let count = |input: Value| {
        let fx = &fx;
        async move { data(&fx.agent("ideas-find", input).await)["total"].clone() }
    };
    assert_eq!(count(json!({ "type": "principle" })).await, 2);
    assert_eq!(count(json!({ "tags": ["beds"] })).await, 2);
    assert_eq!(count(json!({ "tags": ["spring", "nothing"] })).await, 1);
    assert_eq!(count(json!({ "said": "agent" })).await, 1);
    assert_eq!(count(json!({ "said": "unknown" })).await, 1);
    assert_eq!(count(json!({ "standing": ["seed"] })).await, 5);
    assert_eq!(count(json!({ "standing": ["affirmed"] })).await, 0);
    assert_eq!(count(json!({ "state": "declined" })).await, 0);
    assert_eq!(count(json!({ "text": "water" })).await, 2);
    let ranked = fx
        .agent(
            "ideas-find",
            json!({ "text": "water deeply roots", "order": "rank" }),
        )
        .await;
    assert_eq!(ids(&ranked)[0], captured[1]);
    let shown = &data(&ranked)["ideas"][0];
    assert_eq!(
        shown["statement"],
        "Water deeply and rarely, so roots grow down."
    );
    assert_eq!(shown["version"], 1);
    assert_eq!(shown["type"], "principle");
    assert_eq!(shown["said"], "person");
    assert_eq!(shown["standing"], "seed");
    assert!(shown["label"].is_object());
    // Refusals name the field, and list the valid values.
    for (input, field) in [
        (json!({ "order": "rank" }), "order"),
        (json!({ "type": "note" }), "type"),
        (json!({ "tags": ["Beds"] }), "tags"),
        (json!({ "text": "!!!" , "order": "rank" }), "text"),
    ] {
        let refused = fx.agent("ideas-find", input).await;
        assert_eq!(code(&refused), "VALIDATION_ERROR", "{refused}");
        assert_eq!(refused["error"]["details"]["field"], field, "{refused}");
    }
    let typed = fx.agent("ideas-find", json!({ "type": "note" })).await;
    assert_eq!(
        typed["error"]["details"]["valid"].as_array().unwrap().len(),
        7
    );
}

#[tokio::test]
async fn open_shows_the_idea_its_wordings_and_its_standing() {
    let fx = Fx::new();
    let captured = garden(&fx).await;
    let opened = fx.agent("ideas-open", json!({ "id": captured[2] })).await;
    let o = data(&opened);
    assert_eq!(o["id"], captured[2].as_str());
    assert_eq!(o["state"], "live");
    assert_eq!(o["type"], "position");
    assert_eq!(o["tags"], json!(["beds", "spring"]));
    assert_eq!(o["sightings"], 1);
    assert!(o["into"].is_null());
    assert_eq!(o["statement"], "Raised beds warm earlier in spring.");
    assert_eq!(o["said"], "person");
    assert_eq!(o["version"], 1);
    assert_eq!(o["standing"], "seed");
    assert_eq!(o["history"][0]["capturedAt"], "2026-01-01T00:00:00.000Z");
    assert!(o["offered"].is_array());
    assert!(o["staged"].is_null());
    assert_eq!(o["decisions"], json!([]));
}

#[tokio::test]
async fn an_absent_idea_and_an_unreadable_one_are_the_same_not_found() {
    let fx = Fx::with(&config_with(""));
    let theirs = data(
        &fx.stranger(
            "ideas-capture",
            json!({ "ideas": [{ "statement": "Sow peas early.", "type": "principle" }] }),
        )
        .await,
    )["ideas"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut answers = Vec::new();
    for id in [
        theirs.as_str(),
        "idea-000000000000000000000000",
        "not-an-id",
    ] {
        let refused = fx.agent("ideas-open", json!({ "id": id })).await;
        assert_eq!(code(&refused), "NOT_FOUND");
        answers.push((
            refused["error"]["message"].clone(),
            refused["error"]["suggestion"].clone(),
        ));
    }
    assert!(
        answers.windows(2).all(|pair| pair[0] == pair[1]),
        "{answers:?}"
    );
    // Nor is it found, counted or pending for me.
    let found = fx.agent("ideas-find", json!({})).await;
    assert_eq!(data(&found)["total"], 0);
    assert_eq!(data(&found)["pending"]["unreviewed"], 0);
}

#[tokio::test]
async fn every_read_returns_pending() {
    let fx = Fx::new();
    let captured = garden(&fx).await;
    let expected = json!({ "staged": 0, "unreviewed": 5 });
    for (command, input) in [
        ("ideas-find", json!({})),
        ("ideas-open", json!({ "id": captured[0] })),
        ("ideas-match", json!({ "statements": ["Water the beds."] })),
        ("ideas-guide", json!({})),
        ("ideas-ask", json!({ "question": "When should I water?" })),
        (
            "ideas-capture",
            json!({ "ideas": [{ "statement": "Sow peas early.", "type": "principle" }] }),
        ),
    ] {
        let result = fx.agent(command, input).await;
        let pending = &data(&result)["pending"];
        assert!(pending.is_object(), "{command}: {result}");
        if command != "ideas-capture" {
            assert_eq!(*pending, expected, "{command}");
        }
    }
}

#[tokio::test]
async fn find_and_match_fit_the_output_budget_and_page_on() {
    let fx = Fx::new();
    let statements: Vec<String> = (0..40)
        .map(|n| {
            format!("Bed {n} of the allotment wants compost and a mulch of straw every autumn.")
        })
        .collect();
    let refs: Vec<&str> = statements.iter().map(String::as_str).collect();
    fx.capture(&refs).await;
    let fitted = fx
        .agent_with_budget("ideas-find", json!({ "order": "id", "limit": 40 }), 4000)
        .await;
    let shown = ids(&fitted);
    assert!(!shown.is_empty() && shown.len() < 40, "{}", shown.len());
    assert!(fitted.to_string().len() <= 4200);
    assert_eq!(
        warning(&fitted, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        40 - shown.len()
    );
    let next = data(&fitted)["next"].as_str().unwrap().to_owned();
    let rest = fx
        .agent(
            "ideas-find",
            json!({ "order": "id", "limit": 200, "after": next }),
        )
        .await;
    assert_eq!(
        shown.len() + ids(&rest).len(),
        40,
        "the next page starts after the last shown"
    );

    let matched = fx
        .agent_with_budget(
            "ideas-match",
            json!({ "statements": ["Compost the allotment beds in autumn."], "k": 10 }),
            2500,
        )
        .await;
    let candidates = data(&matched)["results"][0]["candidates"]
        .as_array()
        .unwrap()
        .len();
    assert!(candidates < 10, "{candidates}");
    assert!(warning(&matched, "RESULTS_LIMITED").is_some());
}

const VIEW: &str = "Water deeply once a week rather than a little every day.";
const EVIDENCE: &str =
    "In the fixture beds, weekly deep watering sent roots twice as deep as daily sprinkling.";
const QUESTION: &str = "How often should I water, and how deeply?";

/// Scenario 21's ask steps, whose affirmation is step C3's review: here the view is affirmed by a
/// restore, as `affirmed_store` makes one.
#[tokio::test]
async fn ask_returns_the_held_ideas_on_a_question_and_marks_the_seeds() {
    let (fx, kept) = affirmed_store(&[VIEW, EVIDENCE], &[0]).await;
    let asked = fx.agent("ideas-ask", json!({ "question": QUESTION })).await;
    let d = data(&asked);
    assert_eq!(d["found"], 2, "{asked}");
    assert_eq!(d["total"], 2);
    assert_eq!(d["cut"], false);
    assert_eq!(d["attention"]["seeds"], json!([kept[1]]));
    assert_eq!(d["pending"], json!({ "staged": 0, "unreviewed": 1 }));
    assert_eq!(d["admitted"], json!(["unverified", "attested", "affirmed"]));
    let mut shown = ids(&asked);
    shown.sort();
    let mut expected = kept.clone();
    expected.sort();
    assert_eq!(shown, expected);
    for idea in d["ideas"].as_array().unwrap() {
        for member in [
            "id",
            "version",
            "statement",
            "type",
            "tags",
            "said",
            "standing",
            "label",
        ] {
            assert!(idea.get(member).is_some(), "{member}: {idea}");
        }
    }
    assert!(asked.get("reasoning").is_none_or(Value::is_null), "{asked}");

    // Only what the person affirmed.
    let verified = fx
        .agent(
            "ideas-ask",
            json!({ "question": QUESTION, "verifiedOnly": true }),
        )
        .await;
    assert_eq!(data(&verified)["found"], 1);
    assert_eq!(ids(&verified), vec![kept[0].clone()]);
    assert_eq!(data(&verified)["attention"]["seeds"], json!([]));

    // Nothing held bears on it: found 0, and the reasoning says so.
    let nothing = fx
        .agent(
            "ideas-ask",
            json!({ "question": "Which frogs visit ponds?" }),
        )
        .await;
    assert_eq!(data(&nothing)["found"], 0);
    assert_eq!(data(&nothing)["total"], 0);
    let reasoning = nothing["reasoning"].as_str().unwrap();
    assert!(reasoning.contains("ideas-capture"), "{reasoning}");

    // A question with no token the store indexes is answered as found 0, not refused.
    let blank = fx.agent("ideas-ask", json!({ "question": "?! ..." })).await;
    assert_eq!(data(&blank)["found"], 0, "{blank}");
    assert_eq!(data(&blank)["total"], 0);
    assert_eq!(
        data(&blank)["admitted"],
        json!(["unverified", "attested", "affirmed"])
    );
    assert!(blank["reasoning"].is_string());
    let blank_verified = fx
        .agent(
            "ideas-ask",
            json!({ "question": "?! ...", "verifiedOnly": true }),
        )
        .await;
    assert_eq!(data(&blank_verified)["found"], 0, "{blank_verified}");
    assert_eq!(data(&blank_verified)["admitted"], json!(["affirmed"]));
}

#[tokio::test]
async fn ask_ranks_filters_by_type_and_keeps_to_its_limits() {
    let fx = Fx::new();
    let captured = garden(&fx).await;
    let ranked = fx
        .agent(
            "ideas-ask",
            json!({ "question": "Should I water deeply so roots grow down?" }),
        )
        .await;
    assert_eq!(ids(&ranked)[0], captured[1], "{ranked}");
    let typed = fx
        .agent(
            "ideas-ask",
            json!({ "question": "water roots beds", "type": "position" }),
        )
        .await;
    assert_eq!(ids(&typed), vec![captured[2].clone()]);
    let one = fx
        .agent("ideas-ask", json!({ "question": "water", "limit": 1 }))
        .await;
    assert_eq!(data(&one)["found"], 1);
    assert_eq!(data(&one)["total"], 2);
    // The default is the pack's ask_default; past ask_max (50) is refused on `limit`.
    for (input, field) in [
        (json!({ "question": "water", "limit": 51 }), "limit"),
        (json!({ "question": "water", "type": "note" }), "type"),
    ] {
        let refused = fx.agent("ideas-ask", input).await;
        assert_eq!(code(&refused), "VALIDATION_ERROR", "{refused}");
        assert_eq!(refused["error"]["details"]["field"], field, "{refused}");
    }
    // The schema refuses a question of no character or past 1024, before the handler.
    for question in [String::new(), "a".repeat(1025)] {
        let refused = fx.agent("ideas-ask", json!({ "question": question })).await;
        assert_eq!(code(&refused), "VALIDATION_ERROR", "{refused}");
    }
    let mut fx = fx;
    fx.pack_override(
        "main",
        "data/limits.toml",
        Some(
            "statement_chars = 600\ncapture_max = 64\nstage_max = 500\nreview_max = 2000\npart_max = 500\nask_default = 1\nask_max = 2\npage_items = 20\npage_chars = 5800\nreport_min = 50\n",
        ),
    );
    let defaulted = fx.agent("ideas-ask", json!({ "question": "water" })).await;
    assert_eq!(data(&defaulted)["found"], 1, "{defaulted}");
    let past = fx
        .agent("ideas-ask", json!({ "question": "water", "limit": 3 }))
        .await;
    assert_eq!(code(&past), "VALIDATION_ERROR");
}

#[tokio::test]
async fn ask_fits_the_output_budget() {
    let fx = Fx::new();
    let statements: Vec<String> = (0..40)
        .map(|n| format!("Bed {n} wants compost and a mulch of straw every autumn."))
        .collect();
    let refs: Vec<&str> = statements.iter().map(String::as_str).collect();
    fx.capture(&refs).await;
    let fitted = fx
        .agent_with_budget(
            "ideas-ask",
            json!({ "question": "compost mulch straw", "limit": 40 }),
            4000,
        )
        .await;
    let d = data(&fitted);
    let found = d["found"].as_u64().unwrap();
    assert!(found > 0 && found < 40, "{found}");
    assert_eq!(d["ideas"].as_array().unwrap().len() as u64, found);
    assert_eq!(d["total"], 40);
    assert_eq!(
        warning(&fitted, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        40 - found
    );
}

#[tokio::test]
async fn ask_cut_to_nothing_by_the_budget_warns_and_gives_no_reasoning() {
    let fx = Fx::new();
    let long = format!(
        "Compost the beds every autumn. {}",
        "Mulch them with straw. ".repeat(24)
    );
    fx.capture(&[long.trim()]).await;
    let fitted = fx
        .agent_with_budget(
            "ideas-ask",
            json!({ "question": "compost mulch straw" }),
            900,
        )
        .await;
    let d = data(&fitted);
    assert_eq!(d["found"], 0, "{fitted}");
    assert_eq!(d["total"], 1);
    assert!(
        fitted.get("reasoning").is_none_or(Value::is_null),
        "{fitted}"
    );
    assert_eq!(
        warning(&fitted, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        1
    );
}

#[tokio::test]
async fn find_budget_shortening_accounts_for_cursor_refuses_oversized_and_preserves_single_and_empty()
 {
    let fx = Fx::new();
    let statements: Vec<String> = (0..6)
        .map(|n| {
            format!("Allotment plot {n} receives leaf mould every autumn before winter frost.")
        })
        .collect();
    let refs: Vec<&str> = statements.iter().map(String::as_str).collect();
    let mut expected_ids = fx.capture(&refs).await;
    expected_ids.sort();

    let full = fx
        .agent_with_budget("ideas-find", json!({ "order": "id", "limit": 6 }), 64_000)
        .await;
    assert_eq!(ids(&full), expected_ids);
    assert!(data(&full)["next"].is_null());
    assert!(warning(&full, "RESULTS_LIMITED").is_none());
    let full_size = metadata_free_size(&full);
    assert_eq!(
        full["metadata"]["dev.afd/outputBudget"]["usedBytes"],
        full_size
    );

    // Full page fits at measured metadata-free size + 256 and shortens at + 255.
    let exact_fit = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 6 }),
            full_size + 256,
        )
        .await;
    assert_eq!(ids(&exact_fit), expected_ids);
    assert!(data(&exact_fit)["next"].is_null());
    assert!(warning(&exact_fit, "RESULTS_LIMITED").is_none());

    let shortened = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 6 }),
            full_size + 255,
        )
        .await;
    let first_shown = ids(&shortened);
    assert!(!first_shown.is_empty() && first_shown.len() < 6);
    assert_eq!(
        warning(&shortened, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        6 - first_shown.len()
    );
    let next = data(&shortened)["next"].as_str().unwrap().to_owned();
    assert!(!next.is_empty());
    let rest = fx
        .agent(
            "ideas-find",
            json!({ "order": "id", "limit": 6, "after": next }),
        )
        .await;
    let mut combined = first_shown;
    combined.extend(ids(&rest));
    assert_eq!(combined, expected_ids);

    // Account for real cursor size during fitting: build a budget where 2 items with an empty
    // placeholder cursor would fit with +256 headroom, but 2 items with the real cursor do not.
    let two_unshortened = fx
        .agent("ideas-find", json!({ "order": "id", "limit": 2 }))
        .await;
    let real_cursor = data(&two_unshortened)["next"].as_str().unwrap().to_owned();
    assert!(real_cursor.len() > 4, "cursor should exceed placeholder");
    let mut two_shortened_shape = two_unshortened.clone();
    two_shortened_shape["warnings"] = json!([{
        "code": "RESULTS_LIMITED",
        "message": "4 ideas were left out to fit the output budget; ask for fewer",
        "details": { "omitted": 4 }
    }]);
    let two_with_real_cursor = metadata_free_size(&two_shortened_shape);
    let two_at_headroom = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 6 }),
            two_with_real_cursor + 256,
        )
        .await;
    assert_eq!(ids(&two_at_headroom), expected_ids[..2]);
    assert_eq!(
        data(&two_at_headroom)["next"].as_str().unwrap(),
        real_cursor
    );
    let one_because_of_cursor = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 6 }),
            two_with_real_cursor + 255,
        )
        .await;
    assert_eq!(ids(&one_because_of_cursor), expected_ids[..1]);
    assert_eq!(
        warning(&one_because_of_cursor, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        5
    );
    let one_cursor = data(&one_because_of_cursor)["next"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!one_cursor.is_empty());
    let tail = fx
        .agent(
            "ideas-find",
            json!({ "order": "id", "limit": 6, "after": one_cursor }),
        )
        .await;
    assert_eq!(ids(&tail), expected_ids[1..]);

    // When a single shortened item fits the host check, return it; one byte below (or a tiny
    // budget where an empty placeholder page would fit) must be refused with OUTPUT_BUDGET_EXCEEDED.
    let one_short_size = metadata_free_size(&one_because_of_cursor);
    let tight_one = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 6 }),
            one_short_size,
        )
        .await;
    assert_eq!(ids(&tight_one), expected_ids[..1]);
    assert_eq!(data(&tight_one)["next"].as_str().unwrap(), one_cursor);

    let below_one = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 6 }),
            one_short_size - 1,
        )
        .await;
    assert_eq!(code(&below_one), "OUTPUT_BUDGET_EXCEEDED", "{below_one}");
    assert_eq!(
        below_one["error"]["details"]["limitBytes"],
        one_short_size - 1
    );
    assert_eq!(below_one["error"]["details"]["actualBytes"], one_short_size);

    let tiny = fx
        .agent_with_budget("ideas-find", json!({ "order": "id", "limit": 6 }), 400)
        .await;
    assert_eq!(code(&tiny), "OUTPUT_BUDGET_EXCEEDED", "{tiny}");

    // Single-item page keeps its original cursor and no RESULTS_LIMITED warning at exact size,
    // and is refused one byte below.
    let single = fx
        .agent_with_budget("ideas-find", json!({ "order": "id", "limit": 1 }), 64_000)
        .await;
    let single_size = metadata_free_size(&single);
    let single_cursor = data(&single)["next"].as_str().unwrap().to_owned();
    let single_exact = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 1 }),
            single_size,
        )
        .await;
    assert_eq!(ids(&single_exact), expected_ids[..1]);
    assert_eq!(data(&single_exact)["next"].as_str().unwrap(), single_cursor);
    assert!(warning(&single_exact, "RESULTS_LIMITED").is_none());

    let single_below = fx
        .agent_with_budget(
            "ideas-find",
            json!({ "order": "id", "limit": 1 }),
            single_size - 1,
        )
        .await;
    assert_eq!(
        code(&single_below),
        "OUTPUT_BUDGET_EXCEEDED",
        "{single_below}"
    );

    // Genuinely empty reads stay empty without RESULTS_LIMITED.
    let empty = fx
        .agent_with_budget("ideas-find", json!({ "type": "question" }), 1000)
        .await;
    assert_eq!(ids(&empty), Vec::<String>::new());
    assert!(data(&empty)["next"].is_null());
    assert_eq!(data(&empty)["total"], 0);
    assert!(warning(&empty, "RESULTS_LIMITED").is_none());
}

/// Collect the remaining pages of an export starting at `after`, checking order and final manifest.
async fn export_from(fx: &Fx, start: String) -> (Vec<Value>, Value) {
    let mut items = Vec::new();
    let mut after = Some(start);
    loop {
        let mut input = json!({});
        if let Some(cursor) = &after {
            input["after"] = json!(cursor);
        }
        let page = fx.operator("ideas-export", input).await;
        let d = data(&page).clone();
        items.extend(d["items"].as_array().unwrap().iter().cloned());
        match d["next"].as_str() {
            Some(next) => {
                assert!(d.get("manifest").is_none(), "only last page has manifest");
                after = Some(next.to_owned());
            }
            None => return (items, d["manifest"].clone()),
        }
    }
}

#[tokio::test]
async fn export_budget_headroom_boundary_cursor_fitting_and_oversized_refusal() {
    let fx = Fx::new();
    let statements: Vec<String> = (0..4)
        .map(|n| format!("Greenhouse bench {n} starts sweet peas in deep root trainers."))
        .collect();
    let refs: Vec<&str> = statements.iter().map(String::as_str).collect();
    fx.capture(&refs).await;

    let full = fx
        .operator_with_budget("ideas-export", json!({}), 64_000)
        .await;
    let full_items = data(&full)["items"].as_array().unwrap().clone();
    assert_eq!(full_items.len(), 8);
    let expected_manifest = data(&full)["manifest"].clone();
    assert!(data(&full).get("next").is_none());
    assert!(warning(&full, "RESULTS_LIMITED").is_none());
    let full_size = metadata_free_size(&full);
    assert_eq!(
        full["metadata"]["dev.afd/outputBudget"]["usedBytes"],
        full_size
    );

    // Deterministic multi-item export boundary: measured metadata-free size + 256 fits whole,
    // while + 255 shortens cleanly with a usable continuation cursor and warning.
    let at_256 = fx
        .operator_with_budget("ideas-export", json!({}), full_size + 256)
        .await;
    assert_eq!(data(&at_256)["items"], json!(full_items));
    assert_eq!(data(&at_256)["manifest"], expected_manifest);
    assert!(data(&at_256).get("next").is_none());
    assert!(warning(&at_256, "RESULTS_LIMITED").is_none());

    let at_255 = fx
        .operator_with_budget("ideas-export", json!({}), full_size + 255)
        .await;
    let first_items = data(&at_255)["items"].as_array().unwrap().clone();
    assert!(!first_items.is_empty() && first_items.len() < full_items.len());
    assert!(data(&at_255).get("manifest").is_none());
    assert_eq!(
        warning(&at_255, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        full_items.len() - first_items.len()
    );
    let next = data(&at_255)["next"].as_str().unwrap().to_owned();
    assert!(!next.is_empty());
    let (rest_items, rest_manifest) = export_from(&fx, next).await;
    let mut combined = first_items;
    combined.extend(rest_items);
    assert_eq!(combined, full_items);
    assert_eq!(rest_manifest, expected_manifest);

    // Real cursor size boundary on export: 2 items with real cursor `"0:<base64>"` fits at
    // +256 and steps down to 1 item at +255 (where the empty `""` placeholder would have fit).
    let two_page = fx.operator("ideas-export", json!({ "limit": 2 })).await;
    let real_cursor = data(&two_page)["next"].as_str().unwrap().to_owned();
    assert!(real_cursor.len() > 4, "cursor should exceed placeholder");
    let mut two_shortened_shape = two_page.clone();
    two_shortened_shape["warnings"] = json!([{
        "code": "RESULTS_LIMITED",
        "message": "6 items were left out to fit the output budget; ask for fewer",
        "details": { "omitted": 6 }
    }]);
    let two_real_size = metadata_free_size(&two_shortened_shape);

    let two_fit = fx
        .operator_with_budget("ideas-export", json!({}), two_real_size + 256)
        .await;
    assert_eq!(data(&two_fit)["items"].as_array().unwrap().len(), 2);
    assert_eq!(data(&two_fit)["next"].as_str().unwrap(), real_cursor);

    let stepped_down = fx
        .operator_with_budget("ideas-export", json!({}), two_real_size + 255)
        .await;
    let one_items = data(&stepped_down)["items"].as_array().unwrap().clone();
    assert_eq!(one_items, vec![full_items[0].clone()]);
    assert_eq!(
        warning(&stepped_down, "RESULTS_LIMITED").unwrap()["details"]["omitted"],
        7
    );
    let one_cursor = data(&stepped_down)["next"].as_str().unwrap().to_owned();
    assert!(!one_cursor.is_empty());
    let (tail_items, tail_manifest) = export_from(&fx, one_cursor.clone()).await;
    assert_eq!(tail_items, full_items[1..]);
    assert_eq!(tail_manifest, expected_manifest);

    // Oversized single-item refusal: exact single-item size succeeds; one byte below or a tiny
    // budget where an empty placeholder page would fit is refused with OUTPUT_BUDGET_EXCEEDED.
    let one_short_size = metadata_free_size(&stepped_down);
    let tight_one = fx
        .operator_with_budget("ideas-export", json!({}), one_short_size)
        .await;
    assert_eq!(data(&tight_one)["items"], json!(one_items));
    assert_eq!(data(&tight_one)["next"].as_str().unwrap(), one_cursor);

    let below_one = fx
        .operator_with_budget("ideas-export", json!({}), one_short_size - 1)
        .await;
    assert_eq!(code(&below_one), "OUTPUT_BUDGET_EXCEEDED", "{below_one}");
    assert_eq!(
        below_one["error"]["details"]["limitBytes"],
        one_short_size - 1
    );
    assert_eq!(below_one["error"]["details"]["actualBytes"], one_short_size);

    let tiny = fx
        .operator_with_budget("ideas-export", json!({}), 350)
        .await;
    assert_eq!(code(&tiny), "OUTPUT_BUDGET_EXCEEDED", "{tiny}");

    // Genuinely empty archive export stays empty with manifest and no RESULTS_LIMITED.
    let empty_fx = Fx::new();
    let empty_export = empty_fx
        .operator_with_budget("ideas-export", json!({}), 2000)
        .await;
    assert_eq!(data(&empty_export)["items"], json!([]));
    assert!(data(&empty_export).get("next").is_none());
    assert_eq!(
        data(&empty_export)["manifest"]["counts"],
        json!({ "idea": 0, "wording": 0, "review": 0, "proposal": 0, "affirmed": 0 })
    );
    assert!(warning(&empty_export, "RESULTS_LIMITED").is_none());
}

#[tokio::test]
async fn export_last_page_preserves_manifest_and_refuses_below_single_item_size() {
    // Without a final proposal: last record is a wording (trailing review/proposal kinds empty).
    let without_proposal = Fx::new();
    without_proposal
        .capture(&["Cloches protect early lettuce seedlings from late frost."])
        .await;
    let full = without_proposal.operator("ideas-export", json!({})).await;
    let expected_manifest = data(&full)["manifest"].clone();
    let first = without_proposal
        .operator("ideas-export", json!({ "limit": 1 }))
        .await;
    let cursor = data(&first)["next"].as_str().unwrap().to_owned();
    let last = without_proposal
        .operator_with_budget("ideas-export", json!({ "after": cursor }), 64_000)
        .await;
    assert_eq!(data(&last)["items"].as_array().unwrap().len(), 1);
    assert_eq!(data(&last)["items"][0]["kind"], "wording");
    assert!(data(&last).get("next").is_none());
    assert_eq!(data(&last)["manifest"], expected_manifest);
    assert!(warning(&last, "RESULTS_LIMITED").is_none());
    let last_size = metadata_free_size(&last);
    assert_eq!(
        last["metadata"]["dev.afd/outputBudget"]["usedBytes"],
        last_size
    );

    for budget in [last_size + 256, last_size + 255, last_size] {
        let page = without_proposal
            .operator_with_budget("ideas-export", json!({ "after": cursor }), budget)
            .await;
        assert_eq!(
            data(&page)["items"],
            data(&last)["items"],
            "budget {budget}"
        );
        assert!(data(&page).get("next").is_none(), "budget {budget}: {page}");
        assert_eq!(
            data(&page)["manifest"],
            expected_manifest,
            "budget {budget}"
        );
        assert!(warning(&page, "RESULTS_LIMITED").is_none());
    }
    let below = without_proposal
        .operator_with_budget("ideas-export", json!({ "after": cursor }), last_size - 1)
        .await;
    assert_eq!(code(&below), "OUTPUT_BUDGET_EXCEEDED", "{below}");
    assert_eq!(below["error"]["details"]["limitBytes"], last_size - 1);
    assert_eq!(below["error"]["details"]["actualBytes"], last_size);

    // With a final proposal: last record is a proposal (the final kind in KINDS).
    let with_proposal = Fx::new();
    let captured = with_proposal
        .capture(&["Fleece draped over hoops keeps carrot fly off the bed."])
        .await;
    let staged = with_proposal
        .agent(
            "ideas-review-stage",
            json!({
                "name": "spring review",
                "proposals": [{
                    "decide": "affirm",
                    "idea": captured[0],
                    "version": 1,
                    "reason": "The person said it."
                }]
            }),
        )
        .await;
    assert_eq!(data(&staged)["staged"], 1);
    let full_prop = with_proposal.operator("ideas-export", json!({})).await;
    let expected_prop_manifest = data(&full_prop)["manifest"].clone();
    assert_eq!(data(&full_prop)["items"].as_array().unwrap().len(), 4);
    assert_eq!(data(&full_prop)["items"][3]["kind"], "proposal");

    let before_last = with_proposal
        .operator("ideas-export", json!({ "limit": 3 }))
        .await;
    let prop_cursor = data(&before_last)["next"].as_str().unwrap().to_owned();
    let last_prop = with_proposal
        .operator_with_budget("ideas-export", json!({ "after": prop_cursor }), 64_000)
        .await;
    assert_eq!(data(&last_prop)["items"].as_array().unwrap().len(), 1);
    assert_eq!(data(&last_prop)["items"][0]["kind"], "proposal");
    assert!(data(&last_prop).get("next").is_none());
    assert_eq!(data(&last_prop)["manifest"], expected_prop_manifest);
    assert!(warning(&last_prop, "RESULTS_LIMITED").is_none());
    let prop_size = metadata_free_size(&last_prop);
    assert_eq!(
        last_prop["metadata"]["dev.afd/outputBudget"]["usedBytes"],
        prop_size
    );

    for budget in [prop_size + 256, prop_size + 255, prop_size] {
        let page = with_proposal
            .operator_with_budget("ideas-export", json!({ "after": prop_cursor }), budget)
            .await;
        assert_eq!(
            data(&page)["items"],
            data(&last_prop)["items"],
            "budget {budget}"
        );
        assert!(data(&page).get("next").is_none(), "budget {budget}: {page}");
        assert_eq!(
            data(&page)["manifest"],
            expected_prop_manifest,
            "budget {budget}"
        );
        assert!(warning(&page, "RESULTS_LIMITED").is_none());
    }
    let below_prop = with_proposal
        .operator_with_budget(
            "ideas-export",
            json!({ "after": prop_cursor }),
            prop_size - 1,
        )
        .await;
    assert_eq!(code(&below_prop), "OUTPUT_BUDGET_EXCEEDED", "{below_prop}");
    assert_eq!(below_prop["error"]["details"]["limitBytes"], prop_size - 1);
    assert_eq!(below_prop["error"]["details"]["actualBytes"], prop_size);
}

#[tokio::test]
async fn find_two_short_items_at_exact_budget_returns_full_page() {
    let fx = Fx::new();
    fx.capture(&["Mulch.", "Prune."]).await;

    let full = fx.agent_with_budget("ideas-find", json!({}), 64_000).await;
    let expected_ids = ids(&full);
    assert_eq!(expected_ids.len(), 2, "{full}");
    assert!(data(&full)["next"].is_null(), "{full}");
    assert!(warning(&full, "RESULTS_LIMITED").is_none(), "{full}");
    let full_size = metadata_free_size(&full);
    assert_eq!(
        full["metadata"]["dev.afd/outputBudget"]["usedBytes"],
        full_size
    );

    // Confirm the shortened one-item page (with its cursor and RESULTS_LIMITED warning) is at
    // least as large as the full two-item page, so shortening makes the response bigger.
    let one = fx.agent("ideas-find", json!({ "limit": 1 })).await;
    let mut one_shortened = one.clone();
    one_shortened["warnings"] = json!([{
        "code": "RESULTS_LIMITED",
        "message": "1 ideas were left out to fit the output budget; ask for fewer",
        "details": { "omitted": 1 }
    }]);
    let short_size = metadata_free_size(&one_shortened);
    assert!(
        short_size >= full_size,
        "expected shortened 1-item page ({short_size} B) >= full 2-item page ({full_size} B)"
    );

    // Budget equal to S returns both items with no warning; S - 1 is refused.
    let exact = fx
        .agent_with_budget("ideas-find", json!({}), full_size)
        .await;
    assert_eq!(ids(&exact), expected_ids, "{exact}");
    assert!(data(&exact)["next"].is_null(), "{exact}");
    assert!(warning(&exact, "RESULTS_LIMITED").is_none(), "{exact}");

    let below = fx
        .agent_with_budget("ideas-find", json!({}), full_size - 1)
        .await;
    assert_eq!(code(&below), "OUTPUT_BUDGET_EXCEEDED", "{below}");
    assert_eq!(below["error"]["details"]["limitBytes"], full_size - 1);
    assert_eq!(below["error"]["details"]["actualBytes"], full_size);
}

#[tokio::test]
async fn export_two_short_items_at_exact_budget_returns_full_page() {
    let fx = Fx::new();
    let captured = fx.capture(&["Mulch.", "Prune."]).await;
    for (idx, idea) in captured.iter().enumerate() {
        let staged = fx
            .agent(
                "ideas-review-stage",
                json!({
                    "review": "new",
                    "proposals": [{
                        "decide": "affirm",
                        "idea": idea,
                        "version": 1,
                        "reason": format!("Review {idx}.")
                    }]
                }),
            )
            .await;
        assert_eq!(data(&staged)["staged"], 1, "{staged}");
    }

    // Kind 2 (`review`) holds two short review records followed by kind 3 (`proposal`), so the
    // full two-item page carries `next: "3:"` while shortening to one item replaces it with a
    // base64 cursor and adds `RESULTS_LIMITED`, making the shortened page larger than the full one.
    let query = json!({ "after": "2:", "limit": 2 });
    let full = fx
        .operator_with_budget("ideas-export", query.clone(), 64_000)
        .await;
    let full_items = data(&full)["items"].as_array().unwrap().clone();
    assert_eq!(full_items.len(), 2, "{full}");
    assert!(full_items.iter().all(|item| item["kind"] == "review"));
    assert_eq!(data(&full)["next"], "3:", "{full}");
    assert!(data(&full).get("manifest").is_none(), "{full}");
    assert!(warning(&full, "RESULTS_LIMITED").is_none(), "{full}");
    let full_size = metadata_free_size(&full);
    assert_eq!(
        full["metadata"]["dev.afd/outputBudget"]["usedBytes"],
        full_size
    );

    let one = fx
        .operator("ideas-export", json!({ "after": "2:", "limit": 1 }))
        .await;
    let mut one_shortened = one.clone();
    one_shortened["warnings"] = json!([{
        "code": "RESULTS_LIMITED",
        "message": "1 items were left out to fit the output budget; ask for fewer",
        "details": { "omitted": 1 }
    }]);
    let short_size = metadata_free_size(&one_shortened);
    assert!(
        short_size >= full_size,
        "expected shortened 1-item export ({short_size} B) >= full 2-item export ({full_size} B)"
    );

    // Budget equal to S returns both items with no warning; S - 1 is refused.
    let exact = fx
        .operator_with_budget("ideas-export", query.clone(), full_size)
        .await;
    assert_eq!(data(&exact)["items"], json!(full_items), "{exact}");
    assert_eq!(data(&exact)["next"], "3:", "{exact}");
    assert!(warning(&exact, "RESULTS_LIMITED").is_none(), "{exact}");

    let below = fx
        .operator_with_budget("ideas-export", query.clone(), full_size - 1)
        .await;
    assert_eq!(code(&below), "OUTPUT_BUDGET_EXCEEDED", "{below}");
    assert_eq!(below["error"]["details"]["limitBytes"], full_size - 1);
    assert_eq!(below["error"]["details"]["actualBytes"], full_size);

    // Confirm the fallback logs the returned full page's count and last-page flag, not the
    // discarded one-item refill.
    let stub = support::stub::Stub::default();
    {
        let mut state = stub.state.lock().unwrap();
        for id in [
            "rev-000000000000000000000001",
            "rev-000000000000000000000002",
        ] {
            state.records.insert(
                ("review".to_owned(), id.to_owned()),
                json!({ "id": id, "state": "open", "by": "a" }),
            );
        }
        state.records.insert(
            (
                "proposal".to_owned(),
                "prp-000000000000000000000001".to_owned(),
            ),
            json!({
                "id": "prp-000000000000000000000001",
                "review": "rev-000000000000000000000001",
                "state": "staged",
                "decide": "affirm"
            }),
        );
    }
    let stub_full = stub.call_with_budget("ideas-export", query.clone(), 64_000);
    let stub_full_size = metadata_free_size(&stub_full);
    let stub_exact = stub.call_with_budget("ideas-export", query, stub_full_size);
    assert_eq!(data(&stub_exact)["items"].as_array().unwrap().len(), 2);
    assert!(warning(&stub_exact, "RESULTS_LIMITED").is_none());
    assert_eq!(
        stub.state.lock().unwrap().logs.last().map(String::as_str),
        Some("ideas-export: 2 item(s), last page false")
    );
}
