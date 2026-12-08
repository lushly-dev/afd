//! `ideas-capture` (specification, section 7.1): one and 64 items; identical within a call;
//! identical to a held and to a declined idea is a sighting; a replay with the same key writes
//! nothing and answers the same, and finishes a call that stopped part way; candidates exclude
//! the call's own ideas; a failed match still captures, with the warning; bands at each
//! threshold; every fault refuses the call and writes nothing.
use crate::support;
use serde_json::{Value, json};
use support::*;

const BEDS: &str =
    "Raised beds warm earlier in spring, so they lengthen the season in cool climates.";
const LIFTED: &str = "In cold regions a bed lifted off the ground heats up sooner after winter, which gives more growing weeks.";

fn idea(statement: &str) -> Value {
    json!({ "statement": statement, "type": "position", "said": "person" })
}

async fn guide_totals(fx: &Fx) -> Value {
    data(&fx.agent("ideas-guide", json!({})).await)["totals"].clone()
}

#[tokio::test]
async fn one_idea_lands_as_a_seed_with_its_label() {
    let fx = Fx::new();
    let result = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [{ "statement": BEDS, "type": "position", "tags": ["beds", "beds"], "said": "person" }] }),
        )
        .await;
    let d = data(&result);
    assert_eq!(d["captured"], 1);
    assert_eq!(d["sightings"], 0);
    assert_eq!(d["replayed"], false);
    assert_eq!(d["meaning"], "off");
    assert_eq!(d["bandsOn"], "words");
    let first = &d["ideas"][0];
    assert_eq!(first["outcome"], "captured");
    assert_eq!(first["version"], 1);
    assert_eq!(first["standing"], "seed");
    assert_eq!(
        first["label"],
        json!({ "standing": "unverified", "affirmed": null, "source": null })
    );
    assert_eq!(first["candidates"], json!([]));
    let id = first["id"].as_str().unwrap();
    assert!(id.starts_with("idea-") && id.len() == 29, "{id}");
    assert_eq!(d["pending"], json!({ "staged": 0, "unreviewed": 1 }));

    let opened = fx.agent("ideas-open", json!({ "id": id })).await;
    let o = data(&opened);
    assert_eq!(o["statement"], BEDS);
    assert_eq!(o["tags"], json!(["beds"]), "sorted and unique");
    assert_eq!(o["said"], "person");
    assert_eq!(o["state"], "live");
    assert_eq!(o["sightings"], 1);
    assert_eq!(o["history"].as_array().unwrap().len(), 1);
    assert_eq!(o["history"][0]["role"], "held");
}

#[tokio::test]
async fn sixty_four_in_one_call_and_sixty_five_refused() {
    let fx = Fx::new();
    let many: Vec<Value> = (0..64)
        .map(|n| {
            idea(&format!(
                "Bed {n} of the allotment wants compost every autumn."
            ))
        })
        .collect();
    let result = fx.agent("ideas-capture", json!({ "ideas": many })).await;
    assert_eq!(data(&result)["captured"], 64);
    let mut more = many.clone();
    more.push(idea("One bed too many."));
    let refused = fx.agent("ideas-capture", json!({ "ideas": more })).await;
    assert_eq!(code(&refused), "VALIDATION_ERROR", "{refused}");
    assert_eq!(guide_totals(&fx).await["ideas"], 64);
}

/// The default `limits.toml` with `capture_wordings` set to `wordings`.
fn capture_wordings(wordings: u64) -> String {
    include_str!("../../packs/vocabulary/data/limits.toml")
        .lines()
        .map(|line| {
            if line.starts_with("capture_wordings ") {
                format!("capture_wordings = {wordings}")
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(
            "
",
        )
}

fn beds(from: usize, to: usize) -> Vec<Value> {
    (from..to)
        .map(|n| {
            idea(&format!(
                "Bed {n} of the allotment wants compost every autumn."
            ))
        })
        .collect()
}

#[tokio::test]
async fn a_capture_too_large_for_the_store_is_refused_with_the_most_that_fit() {
    // #4534: at `capture_wordings` a whole call of 64 is served; past it the most a call may
    // hold falls in proportion, and a larger call is refused before anything is written.
    let mut fx = Fx::new();
    fx.pack_override("main", "data/limits.toml", Some(&capture_wordings(10)));
    let first = fx
        .agent("ideas-capture", json!({ "ideas": beds(0, 10) }))
        .await;
    assert_eq!(data(&first)["captured"], 10);
    // 10 wordings, at the limit: 64 fit.
    let full = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": beds(10, 74), "idempotencyKey": "full" }),
        )
        .await;
    assert_eq!(data(&full)["captured"], 64);
    // 74 wordings: 64 × 10 / 74 is 8.
    let refused = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": beds(100, 109), "idempotencyKey": "nine" }),
        )
        .await;
    assert_eq!(code(&refused), "QUOTA_EXCEEDED", "{refused}");
    assert_eq!(refused["error"]["retryable"], false, "{refused}");
    assert_eq!(
        refused["error"]["details"],
        json!({ "field": "ideas", "items": 9, "maxItems": 8, "wordings": 74, "captureWordings": 10 })
    );
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    assert!(suggestion.contains("details.maxItems"), "{suggestion}");
    assert_eq!(guide_totals(&fx).await["ideas"], 74, "nothing was written");
    // The suggestion followed: 8 in a call are served.
    let eight = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": beds(100, 108), "idempotencyKey": "eight" }),
        )
        .await;
    assert_eq!(data(&eight)["captured"], 8, "{eight}");
    // 82 wordings. The first call of 64 sent again with its key landed, so it is let through
    // and answers as a replay, writing nothing, though 64 no longer fit.
    let again = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": beds(10, 74), "idempotencyKey": "full" }),
        )
        .await;
    assert_eq!(data(&again)["replayed"], true, "{again}");
    assert_eq!(guide_totals(&fx).await["ideas"], 82);
    // 640 / 82 is 7, and repeats within a call cost no match: 8 items of 7 distinct
    // statements are served.
    let mut repeated = beds(200, 207);
    repeated.push(repeated[0].clone());
    let served = fx
        .agent("ideas-capture", json!({ "ideas": repeated }))
        .await;
    assert_eq!(data(&served)["captured"], 7, "{served}");
    assert_eq!(data(&served)["sightings"], 1, "{served}");
}

#[tokio::test]
async fn the_limit_falls_below_a_full_call_one_wording_past_it() {
    let mut fx = Fx::new();
    fx.pack_override("main", "data/limits.toml", Some(&capture_wordings(64)));
    data(
        &fx.agent("ideas-capture", json!({ "ideas": beds(0, 64) }))
            .await,
    );
    // 64 wordings, at the limit: 64 fit.
    data(
        &fx.agent("ideas-capture", json!({ "ideas": beds(64, 65) }))
            .await,
    );
    // 65: 64 × 64 / 65 is 63.
    let refused = fx
        .agent("ideas-capture", json!({ "ideas": beds(100, 164) }))
        .await;
    assert_eq!(code(&refused), "QUOTA_EXCEEDED", "{refused}");
    assert_eq!(refused["error"]["details"]["maxItems"], 63, "{refused}");
    assert_eq!(refused["error"]["details"]["items"], 64, "{refused}");
}

#[test]
fn a_count_the_host_cannot_answer_leaves_the_capture_to_its_match() {
    // A host cannot be made to refuse a find and serve the capture after it, so the handler is
    // called on a stub whose count of wordings fails (#4534, L-2).
    let stub = support::stub::Stub::default();
    stub.state.lock().unwrap().count_error = Some(umbel_sdk::HostError::Busy("busy".to_owned()));
    let result = stub.call("ideas-capture", json!({ "ideas": [idea(BEDS)] }));
    assert_eq!(data(&result)["captured"], 1, "{result}");
}

#[tokio::test]
async fn a_store_past_what_one_item_can_match_names_the_operator() {
    let mut fx = Fx::new();
    fx.pack_override("main", "data/limits.toml", Some(&capture_wordings(1)));
    // 1 wording, at the limit: 64 fit. 65 wordings: 64 × 1 / 65 is 0, so not even one.
    data(
        &fx.agent("ideas-capture", json!({ "ideas": beds(0, 1) }))
            .await,
    );
    data(
        &fx.agent("ideas-capture", json!({ "ideas": beds(1, 65) }))
            .await,
    );
    let refused = fx
        .agent("ideas-capture", json!({ "ideas": [idea("A third bed.")] }))
        .await;
    assert_eq!(code(&refused), "QUOTA_EXCEEDED", "{refused}");
    assert_eq!(refused["error"]["details"]["maxItems"], 0, "{refused}");
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    assert!(suggestion.contains("capture_wordings"), "{suggestion}");
}

#[tokio::test]
async fn the_same_words_within_a_call_are_one_idea_seen_twice() {
    let fx = Fx::new();
    let result = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [idea(BEDS), idea("  RAISED beds warm earlier in spring, so they lengthen the season in cool climates. ")] }),
        )
        .await;
    let d = data(&result);
    assert_eq!(d["captured"], 1);
    assert_eq!(d["sightings"], 1);
    assert_eq!(d["ideas"][1]["outcome"], "sighting");
    assert_eq!(d["ideas"][1]["id"], d["ideas"][0]["id"]);
    let opened = fx
        .agent("ideas-open", json!({ "id": d["ideas"][0]["id"] }))
        .await;
    assert_eq!(data(&opened)["sightings"], 2);
}

#[tokio::test]
async fn the_same_words_later_are_a_sighting_of_the_held_idea() {
    let fx = Fx::new();
    let ids = fx.capture(&[BEDS]).await;
    let again = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [idea(&BEDS.to_uppercase())] }),
        )
        .await;
    let d = data(&again);
    assert_eq!(d["captured"], 0);
    assert_eq!(d["sightings"], 1);
    let sighting = &d["ideas"][0];
    assert_eq!(sighting["outcome"], "sighting");
    assert_eq!(sighting["id"], ids[0].as_str());
    assert_eq!(sighting["identical"], true);
    assert_eq!(sighting["declined"], false);
    assert_eq!(sighting["standing"], "seed");
    assert_eq!(guide_totals(&fx).await["ideas"], 1);
    let opened = fx.agent("ideas-open", json!({ "id": ids[0] })).await;
    assert_eq!(data(&opened)["sightings"], 2);
}

#[tokio::test]
async fn a_replay_with_the_same_key_writes_nothing_and_answers_the_same() {
    let fx = Fx::new();
    let input = json!({
        "ideas": [idea(BEDS), idea("Mulch is the cheapest irrigation I have."), idea(BEDS)],
        "idempotencyKey": "chat-41/1",
    });
    let first = fx.agent("ideas-capture", input.clone()).await;
    let f = data(&first);
    assert_eq!(
        (f["captured"].clone(), f["sightings"].clone()),
        (json!(2), json!(1))
    );
    let second = fx.agent("ideas-capture", input.clone()).await;
    let s = data(&second);
    assert_eq!(s["replayed"], true);
    assert_eq!(s["captured"], 2);
    assert_eq!(s["sightings"], 1);
    for n in 0..3 {
        assert_eq!(s["ideas"][n]["id"], f["ideas"][n]["id"]);
        assert_eq!(s["ideas"][n]["outcome"], "replayed");
    }
    // Nothing written twice: two ideas, and the first seen twice (its sighting in the call).
    assert_eq!(guide_totals(&fx).await["ideas"], 2);
    let opened = fx
        .agent("ideas-open", json!({ "id": f["ideas"][0]["id"] }))
        .await;
    assert_eq!(data(&opened)["sightings"], 2);
    // The same key from another caller is another key: not a replay, so the space's held
    // ideas are sighted again.
    let other = fx.stranger("ideas-capture", input).await;
    let o = data(&other);
    assert_eq!(o["replayed"], false);
    assert_eq!(o["sightings"], 3);
    assert_eq!(o["ideas"][1]["outcome"], "sighting");
    assert_eq!(o["ideas"][1]["id"], f["ideas"][1]["id"]);
}

#[tokio::test]
async fn a_replayed_sighting_is_counted_once() {
    let fx = Fx::new();
    let ids = fx.capture(&[BEDS]).await;
    let input = json!({ "ideas": [idea(BEDS)], "idempotencyKey": "memo-7" });
    let first = fx.agent("ideas-capture", input.clone()).await;
    assert_eq!(data(&first)["ideas"][0]["outcome"], "sighting");
    let second = fx.agent("ideas-capture", input).await;
    assert_eq!(data(&second)["ideas"][0]["outcome"], "replayed");
    assert_eq!(data(&second)["sightings"], 1);
    let opened = fx.agent("ideas-open", json!({ "id": ids[0] })).await;
    assert_eq!(data(&opened)["sightings"], 2, "one sighting, not two");
}

#[tokio::test]
async fn candidates_name_the_nearest_held_ideas_but_never_the_calls_own() {
    let fx = Fx::new();
    let held = fx.capture(&[BEDS]).await;
    let result = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [idea(LIFTED), idea("A lifted bed in cold regions heats sooner after winter.")] }),
        )
        .await;
    let d = data(&result);
    let mine: Vec<&Value> = d["ideas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| &i["id"])
        .collect();
    for item in d["ideas"].as_array().unwrap() {
        let candidates = item["candidates"].as_array().unwrap();
        assert!(!candidates.is_empty(), "{item}");
        assert_eq!(candidates[0]["id"], held[0].as_str());
        assert_eq!(candidates[0]["version"], 1);
        assert_eq!(candidates[0]["statement"], BEDS);
        assert_eq!(candidates[0]["type"], "principle");
        assert_eq!(candidates[0]["said"], "person");
        assert_eq!(candidates[0]["standing"], "seed");
        assert!(candidates[0]["words"].as_f64().unwrap() > 0.0);
        for candidate in candidates {
            assert!(!mine.contains(&&candidate["id"]), "{candidate}");
        }
    }
    // The first wording keeps what it was offered.
    let opened = fx.agent("ideas-open", json!({ "id": mine[0] })).await;
    let offered = &data(&opened)["offered"];
    assert_eq!(offered[0]["idea"], held[0].as_str());
    assert_eq!(offered[0]["rank"], 1);
}

#[test]
fn a_failed_match_still_captures_with_the_warning() {
    // A host cannot be made to refuse a match and accept the puts after it, so the handler is
    // called on a stub whose match fails as the host's does past its matching size.
    let stub = support::stub::Stub::default();
    stub.state.lock().unwrap().match_error = Some(umbel_sdk::HostError::Invalid(
        "RECORD_QUERY_TOO_BROAD: the kind holds more postings than a match reads".to_owned(),
    ));
    let result = stub.call(
        "ideas-capture",
        json!({ "ideas": [idea(BEDS), idea(LIFTED)] }),
    );
    let d = data(&result);
    assert_eq!(d["captured"], 2);
    assert!(d["ideas"][0]["candidates"].is_null(), "{result}");
    let warned = warning(&result, "MATCH_UNAVAILABLE").unwrap();
    assert_eq!(warned["details"]["host"], "RECORD_QUERY_TOO_BROAD");
    // Both landed: an idea and a held wording each.
    let state = stub.state.lock().unwrap();
    assert_eq!(
        state
            .records
            .keys()
            .filter(|(kind, _)| kind == "idea")
            .count(),
        2
    );
    assert_eq!(
        state
            .records
            .keys()
            .filter(|(kind, _)| kind == "wording")
            .count(),
        2
    );
    // Counts and ids only in the log.
    assert!(state.logs.iter().all(|line| !line.contains("Raised beds")));
}

#[tokio::test]
async fn bands_at_each_threshold() {
    // The words thresholds of a space's pack, set so each band is met: likely-same at 0.9,
    // related at 0.05.
    let mut fx = Fx::new();
    let held = fx.capture(&[BEDS]).await;
    fx.pack_override(
        "main",
        "data/matching.toml",
        Some("candidates = 5\nmax_candidates = 10\nprovisional = true\n[bands.words]\nlikely_same = 0.0\nrelated = 0.0\n"),
    );
    let all = fx
        .agent("ideas-match", json!({ "statements": [LIFTED] }))
        .await;
    let candidate = &data(&all)["results"][0]["candidates"][0];
    assert_eq!(candidate["id"], held[0].as_str());
    assert_eq!(candidate["band"], "likely-same", "at the threshold");
    let words = candidate["words"].as_f64().unwrap();
    fx.pack_override(
        "main",
        "data/matching.toml",
        Some(&format!("candidates = 5\nmax_candidates = 10\n[bands.words]\nlikely_same = 1.0\nrelated = {words}\n")),
    );
    let related = fx
        .agent("ideas-match", json!({ "statements": [LIFTED] }))
        .await;
    assert_eq!(
        data(&related)["results"][0]["candidates"][0]["band"],
        "related"
    );
    fx.pack_override(
        "main",
        "data/matching.toml",
        Some(&format!(
            "candidates = 5\nmax_candidates = 10\n[bands.words]\nlikely_same = 1.0\nrelated = {}\n",
            (words + 0.0001).min(1.0)
        )),
    );
    let distant = fx
        .agent("ideas-match", json!({ "statements": [LIFTED] }))
        .await;
    assert_eq!(
        data(&distant)["results"][0]["candidates"][0]["band"],
        "distant"
    );
    // An identical hit is outside the bands.
    let same = fx
        .agent("ideas-match", json!({ "statements": [BEDS] }))
        .await;
    assert_eq!(
        data(&same)["results"][0]["candidates"][0]["band"],
        "identical"
    );
}

#[tokio::test]
async fn every_fault_refuses_the_call_and_writes_nothing() {
    let fx = Fx::new();
    let faults = [
        (
            json!({ "ideas": [idea(BEDS), { "statement": "Stake dahlias before they need it.", "type": "note" }] }),
            "ideas[1].type",
        ),
        (
            json!({ "ideas": [idea(BEDS), idea("two\nlines")] }),
            "ideas[1].statement",
        ),
        (
            json!({ "ideas": [idea(&"x".repeat(601))] }),
            "ideas[0].statement",
        ),
        (json!({ "ideas": [idea("   ")] }), "ideas[0].statement"),
        (
            json!({ "ideas": [{ "statement": BEDS, "type": "position", "tags": ["Beds"] }] }),
            "ideas[0].tags",
        ),
        (
            json!({ "ideas": [{ "statement": BEDS, "type": "position", "tags": ["a","b","c","d","e","f","g","h","i"] }] }),
            "ideas[0].tags",
        ),
        (
            json!({ "ideas": [idea(BEDS)], "idempotencyKey": "" }),
            "idempotencyKey",
        ),
        (json!({ "ideas": [idea(BEDS)], "k": 11 }), "k"),
    ];
    for (input, field) in faults {
        let refused = fx.agent("ideas-capture", input).await;
        assert_eq!(code(&refused), "VALIDATION_ERROR", "{refused}");
        if refused["error"]["details"]["field"].is_string() {
            assert_eq!(refused["error"]["details"]["field"], field, "{refused}");
        }
        // The plugin's own refusals name the guide; the host's schema check refuses the rest.
        if refused["error"]["details"]["field"].is_string() {
            assert!(
                refused["error"]["suggestion"]
                    .as_str()
                    .unwrap()
                    .contains("ideas-guide"),
                "{refused}"
            );
        }
    }
    let typed = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [{ "statement": BEDS, "type": "note" }] }),
        )
        .await;
    assert!(
        typed["error"]["details"]["valid"]
            .as_array()
            .unwrap()
            .contains(&json!("position"))
    );
    assert_eq!(guide_totals(&fx).await["ideas"], 0);
}

#[test]
fn a_call_that_stopped_part_way_is_finished_by_the_same_key() {
    // The first call wrote both ideas, and its second wording is lost as if the call had stopped
    // between the idea and its wording. Sent again with the same key, it writes only the wording.
    let stub = support::stub::Stub::default();
    stub.state.lock().unwrap().match_error = Some(umbel_sdk::HostError::Busy("busy".to_owned()));
    let input = json!({ "ideas": [idea(BEDS), idea(LIFTED)], "idempotencyKey": "chat-9" });
    let first = stub.call("ideas-capture", input.clone());
    let second_idea = data(&first)["ideas"][1]["id"].as_str().unwrap().to_owned();
    let lost = ("wording".to_owned(), format!("{second_idea}.1"));
    assert!(stub.state.lock().unwrap().records.remove(&lost).is_some());
    let again = stub.call("ideas-capture", input);
    let d = data(&again);
    assert_eq!(d["replayed"], true);
    assert_eq!(d["captured"], 2);
    assert_eq!(d["ideas"][1]["id"], second_idea.as_str());
    let state = stub.state.lock().unwrap();
    assert!(state.records.contains_key(&lost), "the wording is written");
    assert_eq!(state.records.len(), 4, "and nothing else");
}

#[test]
fn a_capture_puts_its_ideas_wordings_and_sightings_in_one_call() {
    // Each put was its own commit, and under `synchronous = FULL` its own sync (#4534).
    let stub = support::stub::Stub::default();
    stub.state.lock().unwrap().match_identical = true;
    data(&stub.call(
        "ideas-capture",
        json!({ "ideas": [idea(BEDS), idea(LIFTED)] }),
    ));
    let third = "Mulch keeps the soil of a bed cool, so it delays the spring warming.";
    let again = stub.call(
        "ideas-capture",
        json!({ "ideas": [idea(BEDS), idea(third)] }),
    );
    let d = data(&again);
    assert_eq!(
        (d["captured"].as_u64(), d["sightings"].as_u64()),
        (Some(1), Some(1)),
        "{d}"
    );
    // Two ideas and their wordings, then a sighting with a new idea and its wording.
    assert_eq!(stub.state.lock().unwrap().writes, vec![4, 3]);
}

#[test]
fn a_sighting_another_writer_moved_is_counted_on_what_it_holds() {
    // The batch's compare-and-set put loses to a write made after the idea was read, and the
    // sighting is made again from the idea as stored.
    let stub = support::stub::Stub::default();
    stub.state.lock().unwrap().match_identical = true;
    let first = stub.call("ideas-capture", json!({ "ideas": [idea(BEDS)] }));
    let id = data(&first)["ideas"][0]["id"].as_str().unwrap().to_owned();
    let before = stub.body("idea", &id).unwrap()["sightings"]
        .as_u64()
        .unwrap();
    stub.state.lock().unwrap().on_put_many = Some(|state| {
        for ((kind, _), body) in &mut state.records {
            if kind == "idea" {
                body["sightings"] = json!(body["sightings"].as_u64().unwrap() + 5);
            }
        }
    });
    let again = stub.call("ideas-capture", json!({ "ideas": [idea(BEDS)] }));
    assert_eq!(data(&again)["sightings"], 1, "{again}");
    let after = stub.body("idea", &id).unwrap()["sightings"]
        .as_u64()
        .unwrap();
    assert_eq!(
        after,
        before + 5 + 1,
        "the other writer's five and this call's one"
    );
    assert_eq!(stub.state.lock().unwrap().writes, vec![2, 1, 1]);
}

/// The records a keyed call sent at the same time wrote, which the stub puts before the batch.
static TWIN: std::sync::Mutex<Vec<((String, String), Value)>> = std::sync::Mutex::new(Vec::new());

#[test]
fn a_keyed_twin_that_wrote_first_makes_the_call_a_replay() {
    // The twin's idea and wording land after this call read the store and before its batch: the
    // idea's put meets its own id, and the item answers as a replay, writing nothing.
    let input = json!({ "ideas": [idea(BEDS)], "idempotencyKey": "chat-twin" });
    let twin = support::stub::Stub::default();
    twin.state.lock().unwrap().match_identical = true;
    let first = twin.call("ideas-capture", input.clone());
    let id = data(&first)["ideas"][0]["id"].clone();
    let written = twin.state.lock().unwrap().records.clone();
    *TWIN.lock().unwrap() = written.clone().into_iter().collect();
    let stub = support::stub::Stub::default();
    {
        let mut state = stub.state.lock().unwrap();
        state.match_identical = true;
        state.on_put_many = Some(|state| state.records.extend(TWIN.lock().unwrap().clone()));
    }
    let again = stub.call("ideas-capture", input);
    let d = data(&again);
    assert_eq!(d["replayed"], true, "{d}");
    assert_eq!(d["captured"], 1);
    assert_eq!(d["ideas"][0]["outcome"], "replayed");
    assert_eq!(d["ideas"][0]["id"], id);
    let state = stub.state.lock().unwrap();
    assert_eq!(state.records, written, "only the twin's records");
    assert_eq!(state.writes, vec![2]);
}

/// A stub holding one idea with two wordings, `BEDS` and `LIFTED`, as a reword leaves them while
/// it runs; and that idea's id and sightings.
fn one_idea_two_wordings() -> (support::stub::Stub, String, u64) {
    let stub = support::stub::Stub::default();
    stub.state.lock().unwrap().match_identical = true;
    let first = stub.call("ideas-capture", json!({ "ideas": [idea(BEDS)] }));
    let id = data(&first)["ideas"][0]["id"].as_str().unwrap().to_owned();
    let mut second = stub.body("wording", &format!("{id}.1")).unwrap();
    second["statement"] = json!(LIFTED);
    second["n"] = json!(2);
    let sightings = stub.body("idea", &id).unwrap()["sightings"]
        .as_u64()
        .unwrap();
    stub.state
        .lock()
        .unwrap()
        .records
        .insert(("wording".to_owned(), format!("{id}.2")), second);
    (stub, id, sightings)
}

#[test]
fn two_items_sighting_one_idea_answer_as_one_after_the_other() {
    // Under a key, the first item's sighting adds the key's digest, so the second answers as a
    // replay of it, as when each sighting was written before the next item was read.
    let (stub, id, before) = one_idea_two_wordings();
    let keyed = stub.call(
        "ideas-capture",
        json!({ "ideas": [idea(BEDS), idea(LIFTED)], "idempotencyKey": "chat-two" }),
    );
    let d = data(&keyed);
    assert_eq!(d["ideas"][0]["outcome"], "sighting", "{d}");
    assert_eq!(d["ideas"][1]["outcome"], "replayed");
    assert_eq!(d["replayed"], true);
    assert_eq!(d["ideas"][1]["id"], id.as_str());
    let now = stub.body("idea", &id).unwrap()["sightings"]
        .as_u64()
        .unwrap();
    assert_eq!(now, before + 1);
    // Without one, both are counted, in one put.
    let plain = stub.call(
        "ideas-capture",
        json!({ "ideas": [idea(BEDS), idea(LIFTED)] }),
    );
    let d = data(&plain);
    assert_eq!(d["ideas"][0]["outcome"], "sighting", "{d}");
    assert_eq!(d["ideas"][1]["outcome"], "sighting");
    let after = stub.body("idea", &id).unwrap()["sightings"]
        .as_u64()
        .unwrap();
    assert_eq!(after, now + 2);
    assert_eq!(stub.state.lock().unwrap().writes, vec![2, 1, 1]);
}

#[test]
fn a_put_refused_in_the_batch_fails_the_call_and_the_same_key_finishes_it() {
    // The first item's idea is refused by the records quota. The puts after it in the batch are
    // still written (W-3), and the call answers the refusal; sent again, it writes the rest.
    let stub = support::stub::Stub::default();
    {
        let mut state = stub.state.lock().unwrap();
        state.match_identical = true;
        state.refuse_in_batch = Some((
            0,
            umbel_sdk::HostError::Invalid(
                "RECORD_QUOTA_EXCEEDED: the records quota limits.kind_records is reached"
                    .to_owned(),
            ),
        ));
    }
    let input = json!({ "ideas": [idea(BEDS), idea(LIFTED)], "idempotencyKey": "chat-quota" });
    let refused = stub.call("ideas-capture", input.clone());
    assert_eq!(code(&refused), "QUOTA_EXCEEDED", "{refused}");
    assert!(
        refused["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("idempotencyKey")
    );
    assert_eq!(
        stub.state.lock().unwrap().records.len(),
        2,
        "the second item's idea and wording"
    );
    let again = stub.call("ideas-capture", input);
    let d = data(&again);
    assert_eq!(d["replayed"], true, "{d}");
    assert_eq!(d["captured"], 2);
    assert_eq!(d["ideas"][0]["outcome"], "captured");
    assert_eq!(d["ideas"][1]["outcome"], "replayed");
    assert_eq!(stub.state.lock().unwrap().records.len(), 4);
}

#[tokio::test]
async fn a_key_sent_again_with_other_ideas_is_refused_and_writes_nothing() {
    let fx = Fx::new();
    let first = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [idea(BEDS)], "idempotencyKey": "chat-12" }),
        )
        .await;
    data(&first);
    let other = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [idea(LIFTED)], "idempotencyKey": "chat-12" }),
        )
        .await;
    assert_eq!(code(&other), "CONFLICT", "{other}");
    assert_eq!(other["error"]["details"]["field"], "idempotencyKey");
    assert_eq!(guide_totals(&fx).await["ideas"], 1);
    // The same statement in other spacing is the same call.
    let again = fx
        .agent(
            "ideas-capture",
            json!({ "ideas": [idea(&format!("  {BEDS}"))], "idempotencyKey": "chat-12" }),
        )
        .await;
    assert_eq!(data(&again)["replayed"], true);
}
