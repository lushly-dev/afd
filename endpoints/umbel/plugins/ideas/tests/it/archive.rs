//! Export and import (specification, section 10): export in pages; an import into an empty
//! second host restores every record and affirmation, with `restored` added; the second host's
//! export has the same manifest digest and counts; importing again adds nothing; an import
//! refused at its first affirmation leaves its records unaffirmed, and run again as the person
//! adds nothing and affirms. Both commands are the command line's only.
//!
//! Version 1's only way to affirm before step C3 is the import itself, so the first store's
//! affirmation is made by importing its own export with one wording marked affirmed.
use crate::support;
use afd::CommandInterface;
use serde_json::{Value, json};
use support::*;

const STATEMENTS: [&str; 3] = [
    "Oil wooden handles every winter.",
    "Sharpen the hoe before the first weeding.",
    "A dull spade bruises roots.",
];

/// Every page of an `ideas-export` stream with `limit`, returning each page's `data` object.
async fn export_pages_with<F, Fut>(limit: u64, mut call: F) -> Vec<Value>
where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    let mut pages = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let mut input = json!({ "limit": limit });
        if let Some(after) = &after {
            input["after"] = json!(after);
        }
        let page = call(input).await;
        let d = data(&page).clone();
        let page_items = d["items"].as_array().unwrap();
        if after.is_some() {
            assert!(
                !page_items.is_empty(),
                "continuation cursor `{}` produced an empty page: {d}",
                after.as_deref().unwrap_or("")
            );
        }
        match d["next"].as_str() {
            Some(next) => {
                assert!(
                    d.get("manifest").is_none(),
                    "only the last page has the manifest"
                );
                after = Some(next.to_owned());
                pages.push(d);
            }
            None => {
                assert!(
                    d.get("manifest").is_some(),
                    "the final page must carry the manifest"
                );
                pages.push(d);
                return pages;
            }
        }
    }
}

/// Every page of the operator's export, with `limit`, returning each page's `data` object.
async fn export_pages(fx: &Fx, limit: u64) -> Vec<Value> {
    export_pages_with(limit, |input| fx.operator("ideas-export", input)).await
}

/// Every page of the operator's export, with `limit`.
async fn export_all(fx: &Fx, limit: u64) -> (Vec<Value>, Value) {
    let pages = export_pages(fx, limit).await;
    let manifest = pages.last().unwrap()["manifest"].clone();
    let items = pages
        .into_iter()
        .flat_map(|page| page["items"].as_array().unwrap().clone())
        .collect();
    (items, manifest)
}

/// A store with three ideas, the second's wording affirmed by its person.
async fn first_store() -> Fx {
    affirmed_store(&STATEMENTS, &[1]).await.0
}

#[tokio::test]
async fn export_in_pages_is_the_whole_in_order() {
    let fx = first_store().await;
    let (whole, manifest) = export_all(&fx, 1000).await;
    let (paged, paged_manifest) = export_all(&fx, 2).await;
    assert_eq!(whole, paged);
    assert_eq!(manifest, paged_manifest);
    let kinds: Vec<&str> = whole.iter().map(|i| i["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        ["idea", "idea", "idea", "wording", "wording", "wording"]
    );
    assert_eq!(manifest["format"], "ideas-archive/1");
    assert_eq!(
        manifest["counts"],
        json!({ "idea": 3, "wording": 3, "review": 0, "proposal": 0, "affirmed": 1 })
    );
    assert!(manifest["digest"].as_str().unwrap().starts_with("sha256:"));
    let affirmed: Vec<&Value> = whole.iter().filter(|i| !i["affirmed"].is_null()).collect();
    assert_eq!(affirmed.len(), 1);
    assert_eq!(affirmed[0]["affirmed"]["level"], "terminal");
    // The first store was itself restored, so its wording keeps the archive's affirmation.
    assert_eq!(
        affirmed[0]["body"]["restored"],
        json!({ "affirmedAt": "2025-12-31T09:00:00.000Z", "level": "terminal" })
    );
}

#[tokio::test]
async fn an_empty_store_restores_everything_and_exports_the_same() {
    let first = first_store().await;
    let (items, manifest) = export_all(&first, 1000).await;
    let second = Fx::new();
    let restored = second
        .person(
            "ideas-import",
            json!({ "items": items, "manifest": manifest }),
        )
        .await;
    let d = data(&restored);
    assert_eq!(
        d["added"],
        json!({ "idea": 3, "wording": 3, "review": 0, "proposal": 0 })
    );
    assert_eq!(d["affirmed"], 1);
    assert_eq!(d["matches"], true);
    assert_eq!(d["differs"]["count"], 0);
    let (again, again_manifest) = export_all(&second, 1000).await;
    assert_eq!(again_manifest["digest"], manifest["digest"]);
    assert_eq!(again_manifest["counts"], manifest["counts"]);
    // The affirmation is a new decision, made now; the archive's is kept in `restored`.
    let wording = again.iter().find(|i| !i["affirmed"].is_null()).unwrap();
    assert_eq!(wording["affirmed"]["at"], "2026-01-01T00:00:00.000Z");
    assert_eq!(wording["affirmed"]["level"], "terminal");
    let first_affirmed = items.iter().find(|i| !i["affirmed"].is_null()).unwrap();
    assert_eq!(
        wording["body"]["restored"],
        first_affirmed["body"]["restored"]
    );
    let opened = second
        .agent("ideas-open", json!({ "id": wording["body"]["idea"] }))
        .await;
    assert_eq!(data(&opened)["standing"], "affirmed");

    // Imported again: nothing added, all the same, and the affirmation already there.
    let twice = second
        .person(
            "ideas-import",
            json!({ "items": items, "manifest": manifest }),
        )
        .await;
    let t = data(&twice);
    assert_eq!(
        t["added"],
        json!({ "idea": 0, "wording": 0, "review": 0, "proposal": 0 })
    );
    assert_eq!(
        t["same"],
        json!({ "idea": 3, "wording": 3, "review": 0, "proposal": 0 })
    );
    assert_eq!(t["matches"], true);
}

#[tokio::test]
async fn a_refused_import_leaves_records_unaffirmed_until_the_person_runs_it() {
    let first = first_store().await;
    let (items, manifest) = export_all(&first, 1000).await;
    let second = Fx::new();
    let input = json!({ "items": items, "manifest": manifest });
    // At a terminal, but with an agent's variable set: the gate asks and passes, and the host
    // gives no proof, so the first affirmation is refused.
    let (refused, asked) = second
        .terminal(
            "ideas-import",
            input.clone(),
            true,
            &[],
            &[("CLAUDECODE", "1")],
        )
        .await;
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(asked[0].contains("re-affirming the wordings the archive says you affirmed"));
    assert_eq!(code(&refused), "FORBIDDEN", "{refused}");
    assert_eq!(
        refused["error"]["details"]["host"],
        "RECORD_DECISION_NOT_GATED"
    );
    assert!(
        refused["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("Have the space's person confirm it")
    );
    // What was put before the refusal stays, unaffirmed.
    let guide = second.agent("ideas-guide", json!({})).await;
    assert_eq!(data(&guide)["totals"]["affirmed"], 0);
    assert!(data(&guide)["totals"]["ideas"].as_u64().unwrap() >= 1);
    // `--yes` is refused before the handler runs, and asks nothing.
    let (yes, asked) = second
        .terminal("ideas-import", input.clone(), true, &["--yes"], &[])
        .await;
    assert_eq!(yes["success"], false, "{yes}");
    assert!(asked.is_empty());
    // As the person: what was there is the same, the rest is added, and the wording affirmed.
    let done = second.person("ideas-import", input).await;
    let d = data(&done);
    assert_eq!(d["affirmed"], 1);
    assert_eq!(d["matches"], true);
    let guide = second.agent("ideas-guide", json!({})).await;
    assert_eq!(data(&guide)["totals"]["affirmed"], 1);
}

#[tokio::test]
async fn neither_is_offered_to_an_agent() {
    let fx = Fx::new();
    for (command, input) in [
        ("ideas-export", json!({})),
        (
            "ideas-import",
            json!({ "items": [{ "kind": "idea", "id": "idea-000000000000000000000000", "body": {}, "affirmed": null }] }),
        ),
    ] {
        for interface in [CommandInterface::Mcp, CommandInterface::Agent] {
            let refused = fx
                .call(
                    agent_for("gardener-bot", "ada"),
                    interface,
                    command,
                    input.clone(),
                )
                .await;
            assert_eq!(code(&refused), "COMMAND_NOT_EXPOSED", "{refused}");
        }
    }
}

#[tokio::test]
async fn an_item_that_is_not_its_kinds_body_refuses_the_whole_import() {
    let fx = Fx::new();
    let bad = json!({ "items": [
        { "kind": "idea", "id": "idea-000000000000000000000000", "body": { "id": "idea-000000000000000000000001" }, "affirmed": null },
    ] });
    let refused = fx.person("ideas-import", bad).await;
    assert_eq!(code(&refused), "VALIDATION_ERROR");
    assert_eq!(refused["error"]["details"]["field"], "items[0].body");
    let guide = fx.agent("ideas-guide", json!({})).await;
    assert_eq!(data(&guide)["totals"]["ideas"], 0);
}

#[tokio::test]
async fn an_archive_never_affirms_a_wording_the_import_did_not_write() {
    // An agent exports the store, marks its own seeds affirmed and asks the person to "restore"
    // it into the same store: nothing is written, so nothing is affirmed (section 13).
    let fx = Fx::new();
    let ids = fx.capture(&STATEMENTS).await;
    let exported = fx.operator("ideas-export", json!({})).await;
    let mut items = data(&exported)["items"].as_array().unwrap().clone();
    for item in &mut items {
        if item["kind"] == "wording" {
            item["affirmed"] = json!({ "at": "2025-12-31T09:00:00.000Z", "level": "terminal" });
        }
    }
    // One wording also differs from what the store holds.
    let changed = items
        .iter_mut()
        .find(|item| item["kind"] == "wording" && item["body"]["idea"] == ids[0].as_str())
        .unwrap();
    changed["body"]["tags"] = json!(["handles"]);
    let imported = fx.person("ideas-import", json!({ "items": items })).await;
    let d = data(&imported);
    assert_eq!(d["affirmed"], 0, "{imported}");
    assert_eq!(d["unaffirmed"]["count"], 3);
    assert_eq!(d["differs"]["count"], 1);
    assert_eq!(d["differs"]["ids"], json!([format!("{}.1", ids[0])]));
    assert_eq!(d["same"]["wording"], 2);
    let guide = fx.agent("ideas-guide", json!({})).await;
    assert_eq!(data(&guide)["totals"]["affirmed"], 0);
    assert_eq!(data(&guide)["totals"]["seeds"], 3);
}

#[tokio::test]
async fn an_archive_item_out_of_shape_refuses_the_import() {
    let fx = Fx::new();
    fx.capture(&STATEMENTS[..1]).await;
    let exported = fx.operator("ideas-export", json!({})).await;
    let items = data(&exported)["items"].as_array().unwrap().clone();
    let (idea, wording) = (items[0].clone(), items[1].clone());
    let mut cases = Vec::new();
    // An id without its prefix or with too few digits.
    let mut bad = idea.clone();
    bad["id"] = json!("thought-000000000000000000000000");
    bad["body"]["id"] = bad["id"].clone();
    cases.push((bad, "items[0].body"));
    let mut bad = idea.clone();
    bad["id"] = json!("idea-123");
    bad["body"]["id"] = bad["id"].clone();
    cases.push((bad, "items[0].body"));
    // More wordings than an idea may have, a held past them, an unknown state.
    for (member, value) in [
        ("wordings", json!(1001)),
        ("held", json!(3)),
        ("state", json!("lost")),
    ] {
        let mut bad = idea.clone();
        bad["body"][member] = value;
        cases.push((bad, "items[0].body"));
    }
    // A wording with n 0, a type the pack lacks, unsorted tags, an unknown role or said.
    for (member, value) in [
        ("type", json!("note")),
        ("tags", json!(["b", "a"])),
        ("role", json!("lost")),
        ("said", json!("someone")),
    ] {
        let mut bad = wording.clone();
        bad["body"][member] = value;
        cases.push((bad, "items[0].body"));
    }
    let mut bad = wording.clone();
    bad["body"]["n"] = json!(0);
    cases.push((bad, "items[0].body"));
    // A review or proposal id of the wrong shape.
    cases.push((
        json!({ "kind": "review", "id": "review-1", "body": { "id": "review-1", "state": "open", "by": "human:ada" }, "affirmed": null }),
        "items[0].body",
    ));
    for (item, field) in cases {
        let refused = fx.person("ideas-import", json!({ "items": [item] })).await;
        assert_eq!(code(&refused), "VALIDATION_ERROR", "{item}: {refused}");
        assert_eq!(refused["error"]["details"]["field"], field, "{item}");
    }
}

/// Import exported pages one by one into `fx`, asserting zero differences and manifest match on
/// the final page.
async fn import_pages(fx: &Fx, pages: &[Value]) {
    for page in pages {
        let imported = fx.person("ideas-import", page_input(page)).await;
        let d = data(&imported);
        assert_eq!(d["differs"]["count"], 0);
        if page.get("manifest").is_some() {
            assert_eq!(d["matches"], true);
        }
    }
}

#[test]
fn shortened_tail_pages_compute_manifest_only_once() {
    use umbel_store::lane::MAX_FIND_LIMIT;

    let stub = support::stub::Stub::default();
    {
        let mut state = stub.state.lock().unwrap();
        for i in 0..40 {
            state.records.insert(
                ("idea".into(), format!("i{i:02}")),
                json!({"statement": "x".repeat(256)}),
            );
        }
        // Only the initial fill and a manifest scan start at the first idea
        // with the host's maximum limit. Every shortened refill asks for less.
        state.on_find = Some(|state, query| {
            if query.kind == "idea" && query.after.is_none() && query.limit == MAX_FIND_LIMIT {
                state.logs.push("scan".into());
            }
        });
    }
    let mut input = json!({"limit": 1000});
    let mut shortened = 0;
    let mut seen = 0;
    loop {
        let page = stub.call_with_budget("ideas-export", input.clone(), 3000);
        let d = data(&page);
        seen += d["items"].as_array().unwrap().len();
        if let Some(next) = d["next"].as_str() {
            assert!(d.get("manifest").is_none());
            assert!(seen < 40);
            input["after"] = json!(next);
            shortened += 1;
        } else {
            assert_eq!(d["manifest"]["counts"]["idea"], 40);
            break;
        }
    }
    assert_eq!(seen, 40);
    assert!(shortened >= 3);
    let state = stub.state.lock().unwrap();
    let starts = state.logs.iter().filter(|line| *line == "scan").count();
    assert_eq!(starts - 1, 1, "whole-archive scans");
}

#[test]
fn streaming_manifest_digest_matches_canonical_array_hash() {
    use umbel_store::{ContentHash, canonical_json};

    let stub = support::stub::Stub::default();
    let mut entries = Vec::new();
    let check = |entries: &[Value]| {
        let page = stub.call("ideas-export", json!({}));
        let expected = ContentHash::of(canonical_json(&Value::Array(entries.to_vec())).as_bytes());
        assert_eq!(data(&page)["manifest"]["digest"], expected.as_str());
    };
    check(&entries);
    for (kind, body) in [
        ("idea", json!({"nested": {"z": 1, "a": "雪\n\""}})),
        ("wording", json!({"statement": "A seed"})),
        ("review", json!({})),
        ("proposal", json!({"state": "unstaged", "effect": null})),
    ] {
        stub.state
            .lock()
            .unwrap()
            .records
            .insert((kind.into(), "id".into()), body.clone());
        entries.push(json!([kind, "id", body, false]));
        check(&entries);
    }
}

/// Build a stub with 1 idea, 1 wording, 1 review, and 1 proposal, then remove `drop_kind`.
fn stub_without_kind(drop_kind: &str) -> support::stub::Stub {
    let stub = support::stub::Stub::default();
    let captured = stub.call(
        "ideas-capture",
        json!({ "ideas": [{ "statement": STATEMENTS[0], "type": "principle", "said": "person" }] }),
    );
    let idea_id = data(&captured)["ideas"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let staged = stub.call(
        "ideas-review-stage",
        json!({
            "name": "winter tools",
            "proposals": [{
                "decide": "affirm",
                "idea": idea_id,
                "version": 1,
                "reason": "The person said it."
            }]
        }),
    );
    assert_eq!(staged["success"], true, "{staged}");
    let before = stub.state.lock().unwrap().records.len();
    stub.state
        .lock()
        .unwrap()
        .records
        .retain(|(kind, _), _| kind != drop_kind);
    assert_eq!(stub.state.lock().unwrap().records.len(), before - 1);
    stub
}

#[tokio::test]
async fn explicit_limit_one_ends_on_final_nonempty_page_and_round_trips() {
    // Reproduction of #5489: one idea, one wording, no reviews or proposals, generous budget,
    // `limit: 1` on every request.
    let first = Fx::new();
    first.capture(&STATEMENTS[..1]).await;

    let (whole, whole_manifest) = export_all(&first, 1000).await;
    let pages = export_pages(&first, 1).await;

    assert_eq!(
        pages.len(),
        2,
        "expected exactly 2 nonempty pages: {pages:?}"
    );
    assert_eq!(pages[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(pages[0]["items"][0]["kind"], "idea");
    assert!(pages[0].get("next").and_then(Value::as_str).is_some());
    assert!(pages[0].get("manifest").is_none());

    assert_eq!(pages[1]["items"].as_array().unwrap().len(), 1);
    assert_eq!(pages[1]["items"][0]["kind"], "wording");
    assert!(
        pages[1].get("next").is_none(),
        "no spurious next on final page: {}",
        pages[1]
    );
    assert_eq!(pages[1]["manifest"], whole_manifest);

    let paged_items: Vec<Value> = pages
        .iter()
        .flat_map(|p| p["items"].as_array().unwrap().clone())
        .collect();
    assert_eq!(paged_items, whole);
    assert_eq!(
        whole_manifest["counts"],
        json!({ "idea": 1, "wording": 1, "review": 0, "proposal": 0, "affirmed": 0 })
    );

    // Every exported page can be imported as-is into a fresh store and round-trips to the same digest.
    let second = Fx::new();
    import_pages(&second, &pages).await;
    let (again, again_manifest) = export_all(&second, 1).await;
    assert_eq!(again, whole);
    assert_eq!(again_manifest, whole_manifest);
}

#[tokio::test]
async fn explicit_limit_reaches_later_nonempty_kinds_in_order() {
    // All four kinds present: idea, wording, review, proposal.
    let full = Fx::new();
    let ids = full.capture(&STATEMENTS[..1]).await;
    let staged = full
        .agent(
            "ideas-review-stage",
            json!({
                "name": "winter tools",
                "proposals": [{
                    "decide": "affirm",
                    "idea": ids[0],
                    "version": 1,
                    "reason": "The person said it."
                }]
            }),
        )
        .await;
    assert_eq!(staged["success"], true, "{staged}");

    let (whole, whole_manifest) = export_all(&full, 1000).await;
    let pages = export_pages(&full, 1).await;
    assert_eq!(pages.len(), 4, "expected 4 nonempty pages: {pages:?}");
    let kinds: Vec<&str> = pages
        .iter()
        .map(|p| p["items"][0]["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["idea", "wording", "review", "proposal"]);
    for page in &pages[..3] {
        assert!(page.get("next").and_then(Value::as_str).is_some());
        assert!(page.get("manifest").is_none());
    }
    assert!(pages[3].get("next").is_none());
    assert_eq!(pages[3]["manifest"], whole_manifest);
    let paged_items: Vec<Value> = pages
        .iter()
        .flat_map(|p| p["items"].as_array().unwrap().clone())
        .collect();
    assert_eq!(paged_items, whole);

    // Page-by-page import of all four kinds into a fresh store restores every record and matches
    // the original manifest digest on re-export with `limit: 1`.
    let restored = Fx::new();
    import_pages(&restored, &pages).await;
    let restored_pages = export_pages(&restored, 1).await;
    assert_eq!(restored_pages.len(), 4);
    let restored_kinds: Vec<&str> = restored_pages
        .iter()
        .map(|p| p["items"][0]["kind"].as_str().unwrap())
        .collect();
    assert_eq!(restored_kinds, ["idea", "wording", "review", "proposal"]);
    assert_eq!(restored_pages[3]["manifest"], whole_manifest);
    assert_eq!(restored_pages[3]["items"][0]["body"]["state"], "unstaged");

    // Trailing empty proposal kind: idea, wording, review (0 proposals) imported into a fresh store.
    let no_proposals_items: Vec<Value> = whole
        .iter()
        .filter(|item| item["kind"] != "proposal")
        .cloned()
        .collect();
    let three_kinds = Fx::new();
    let imported = three_kinds
        .person("ideas-import", json!({ "items": no_proposals_items }))
        .await;
    assert_eq!(imported["success"], true, "{imported}");
    let (three_whole, three_manifest) = export_all(&three_kinds, 1000).await;
    let three_pages = export_pages(&three_kinds, 1).await;
    assert_eq!(
        three_pages.len(),
        3,
        "expected 3 nonempty pages: {three_pages:?}"
    );
    let three_kinds_order: Vec<&str> = three_pages
        .iter()
        .map(|p| p["items"][0]["kind"].as_str().unwrap())
        .collect();
    assert_eq!(three_kinds_order, ["idea", "wording", "review"]);
    assert!(three_pages[2].get("next").is_none());
    assert_eq!(three_pages[2]["manifest"], three_manifest);
    let three_paged: Vec<Value> = three_pages
        .iter()
        .flat_map(|p| p["items"].as_array().unwrap().clone())
        .collect();
    assert_eq!(three_paged, three_whole);

    // Empty intermediate kind (review absent, proposal present) via Stub: probe skips empty kind
    // and reaches the later nonempty kind in order without emitting an empty page.
    let stub = stub_without_kind("review");

    let stub_whole = stub.call("ideas-export", json!({ "limit": 1000 }));
    let stub_whole_data = data(&stub_whole).clone();
    let stub_pages = export_pages_with(1, |input| async { stub.call("ideas-export", input) }).await;
    assert_eq!(
        stub_pages.len(),
        3,
        "expected 3 nonempty pages: {stub_pages:?}"
    );
    let stub_kinds: Vec<&str> = stub_pages
        .iter()
        .map(|p| p["items"][0]["kind"].as_str().unwrap())
        .collect();
    assert_eq!(stub_kinds, ["idea", "wording", "proposal"]);
    assert_eq!(stub_pages[2]["manifest"], stub_whole_data["manifest"]);
}

#[tokio::test]
async fn empty_archive_returns_zero_manifest_without_next() {
    let empty = Fx::new();
    for input in [json!({}), json!({ "limit": 1 })] {
        let exported = empty.operator("ideas-export", input.clone()).await;
        let d = data(&exported);
        assert_eq!(d["items"], json!([]), "{input}: {d}");
        assert!(d.get("next").is_none(), "{input}: {d}");
        assert_eq!(d["manifest"]["format"], "ideas-archive/1");
        assert_eq!(
            d["manifest"]["counts"],
            json!({ "idea": 0, "wording": 0, "review": 0, "proposal": 0, "affirmed": 0 })
        );
        assert!(
            d["manifest"]["digest"]
                .as_str()
                .unwrap()
                .starts_with("sha256:")
        );
    }
}

#[tokio::test]
async fn tight_budget_export_pages_to_final_nonempty_manifest() {
    let fx = Fx::new();
    fx.capture(&STATEMENTS[..1]).await;
    let (whole, whole_manifest) = export_all(&fx, 1000).await;

    // Measure full 2-item, first 1-item, and final 1-item+manifest responses.
    let full = fx
        .operator_with_budget("ideas-export", json!({ "limit": 1000 }), 4_000_000)
        .await;
    let full_bytes = full["metadata"]["dev.afd/outputBudget"]["usedBytes"]
        .as_u64()
        .unwrap();
    let first_single = fx
        .operator_with_budget("ideas-export", json!({ "limit": 1 }), 4_000_000)
        .await;
    let first_single_bytes = first_single["metadata"]["dev.afd/outputBudget"]["usedBytes"]
        .as_u64()
        .unwrap();
    let one_with_manifest = fx
        .operator_with_budget(
            "ideas-export",
            json!({ "after": "1:", "limit": 1 }),
            4_000_000,
        )
        .await;
    let one_bytes = one_with_manifest["metadata"]["dev.afd/outputBudget"]["usedBytes"]
        .as_u64()
        .unwrap();
    assert!(
        one_bytes < full_bytes,
        "expected 1 item + manifest ({one_bytes}) < 2 items + manifest ({full_bytes})"
    );
    // Budget fits 1 item + manifest (and 1 item + RESULTS_LIMITED + next), but not all 2 items.
    let tight_budget = full_bytes - 1;
    assert!(
        tight_budget >= one_bytes + 128,
        "tight budget ({tight_budget}) must fit one shortened page ({one_bytes})"
    );

    let first_page = fx
        .operator_with_budget("ideas-export", json!({ "limit": 1000 }), tight_budget)
        .await;
    let first_data = data(&first_page);
    assert_eq!(first_data["items"].as_array().unwrap().len(), 1);
    assert_eq!(first_data["items"][0]["kind"], "idea");
    assert!(first_data.get("manifest").is_none());
    let limited = warning(&first_page, "RESULTS_LIMITED").expect("RESULTS_LIMITED warning");
    assert_eq!(limited["details"]["omitted"], 1);
    let next = first_data["next"]
        .as_str()
        .expect("shortened page must carry next");

    let second_page = fx
        .operator_with_budget(
            "ideas-export",
            json!({ "after": next, "limit": 1 }),
            tight_budget,
        )
        .await;
    let second_data = data(&second_page);
    assert_eq!(second_data["items"].as_array().unwrap().len(), 1);
    assert_eq!(second_data["items"][0]["kind"], "wording");
    assert!(
        second_data.get("next").is_none(),
        "final page under tight budget must not emit spurious next: {second_data}"
    );
    assert_eq!(second_data["manifest"], whole_manifest);
    assert!(warning(&second_page, "RESULTS_LIMITED").is_none());

    let default_limit_second = fx
        .operator_with_budget("ideas-export", json!({ "after": next }), tight_budget)
        .await;
    assert_eq!(data(&default_limit_second), second_data);
    assert!(warning(&default_limit_second, "RESULTS_LIMITED").is_none());

    let collected = vec![
        first_data["items"][0].clone(),
        second_data["items"][0].clone(),
    ];
    assert_eq!(collected, whole);

    // A budget one byte too small for a single record is refused with OUTPUT_BUDGET_EXCEEDED on
    // both non-final and final explicit-limit pages (never an empty page or broken cursor).
    let below_first = fx
        .operator_with_budget(
            "ideas-export",
            json!({ "limit": 1 }),
            first_single_bytes - 1,
        )
        .await;
    assert_eq!(
        code(&below_first),
        "OUTPUT_BUDGET_EXCEEDED",
        "{below_first}"
    );
    assert_eq!(
        below_first["error"]["details"]["limitBytes"],
        first_single_bytes - 1
    );
    assert_eq!(
        below_first["error"]["details"]["actualBytes"],
        first_single_bytes
    );

    let below_final = fx
        .operator_with_budget(
            "ideas-export",
            json!({ "after": next, "limit": 1 }),
            one_bytes - 1,
        )
        .await;
    assert_eq!(
        code(&below_final),
        "OUTPUT_BUDGET_EXCEEDED",
        "{below_final}"
    );
    assert_eq!(below_final["error"]["details"]["limitBytes"], one_bytes - 1);
    assert_eq!(below_final["error"]["details"]["actualBytes"], one_bytes);
}

#[test]
fn shortened_refill_ending_at_last_record_gains_manifest_within_budget() {
    // Drop the trailing review record once the budget-shortening loop re-calls `fill` with
    // `limit == 2`, so the shortened page now ends at the final record (wording) and gains the
    // manifest instead of returning a spurious `"2:"` cursor.
    let drop_review_on_refill =
        |state: &mut support::stub::State, query: &umbel_sdk::umbel_store::lane::RecordFind| {
            if query.kind == "idea" && query.limit == 2 && query.after.is_none() {
                state.records.retain(|(kind, _), _| kind != "review");
            }
        };

    // Measure baseline sizes for 3-record export, 2-record export (with manifest), and 2-record
    // shortened shape (without manifest) so both subcases hit deterministic byte boundaries.
    let probe_stub = stub_without_kind("proposal");
    let three_full = probe_stub.call("ideas-export", json!({ "limit": 500 }));
    let three_bytes = metadata_free_size(&three_full);
    let mut two_without_manifest = probe_stub.call("ideas-export", json!({ "limit": 2 }));
    two_without_manifest["data"]["next"] = json!("");
    two_without_manifest["warnings"] = json!([{
        "code": "RESULTS_LIMITED",
        "message": "1 items were left out to fit the output budget; ask for fewer",
        "details": { "omitted": 1 }
    }]);
    let two_shortened_bytes = metadata_free_size(&two_without_manifest);

    probe_stub
        .state
        .lock()
        .unwrap()
        .records
        .retain(|(kind, _), _| kind != "review");
    let two_full = probe_stub.call("ideas-export", json!({ "limit": 500 }));
    let two_items = data(&two_full)["items"].as_array().unwrap().clone();
    let two_manifest = data(&two_full)["manifest"].clone();
    let two_with_manifest_bytes = metadata_free_size(&two_full);
    assert!(
        two_shortened_bytes < two_with_manifest_bytes && two_with_manifest_bytes < three_bytes,
        "expected {two_shortened_bytes} < {two_with_manifest_bytes} < {three_bytes}"
    );

    // Subcase 1: the shortened refill (2 records) gains the manifest and still fits the budget
    // (including 256-byte headroom). It returns all 2 remaining records once with manifest and no
    // `next`.
    let fits_stub = stub_without_kind("proposal");
    fits_stub.state.lock().unwrap().on_find = Some(drop_review_on_refill);
    let fits_budget = two_with_manifest_bytes + 256;
    assert!(fits_budget < three_bytes + 256);
    let fits_page =
        fits_stub.call_with_budget("ideas-export", json!({ "limit": 500 }), fits_budget);
    let fits_data = data(&fits_page);
    assert_eq!(fits_data["items"], json!(two_items));
    assert!(
        fits_data.get("next").is_none(),
        "shortened refill at last record must omit next: {fits_data}"
    );
    assert_eq!(fits_data["manifest"], two_manifest);
    assert!(warning(&fits_page, "RESULTS_LIMITED").is_none());
    assert!(
        metadata_free_size(&fits_page) + 256 <= fits_budget,
        "returned page must fit within budget + headroom"
    );

    // Subcase 2: gaining the manifest pushes the 2-record refill over budget + headroom, so the
    // loop steps down to 1 record with a real `next` cursor; following `next` finishes on the
    // final nonempty page with the manifest once and no records lost or repeated.
    let step_stub = stub_without_kind("proposal");
    step_stub.state.lock().unwrap().on_find = Some(drop_review_on_refill);
    let step_budget = two_with_manifest_bytes + 255;
    assert!(
        step_budget >= two_shortened_bytes + 256,
        "step budget ({step_budget}) must let fit_count pick kept = 2 ({two_shortened_bytes} + 256)"
    );
    let page1 = step_stub.call_with_budget("ideas-export", json!({ "limit": 500 }), step_budget);
    let page1_data = data(&page1);
    assert_eq!(page1_data["items"], json!([two_items[0].clone()]));
    assert!(page1_data.get("manifest").is_none());
    assert!(warning(&page1, "RESULTS_LIMITED").is_some());
    assert!(
        metadata_free_size(&page1) + 256 <= step_budget,
        "stepped-down page 1 must fit within budget + headroom"
    );
    let next = page1_data["next"]
        .as_str()
        .expect("stepped-down page 1 must carry next");

    let page2 = step_stub.call_with_budget(
        "ideas-export",
        json!({ "after": next, "limit": 500 }),
        step_budget,
    );
    let page2_data = data(&page2);
    assert_eq!(page2_data["items"], json!([two_items[1].clone()]));
    assert!(page2_data.get("next").is_none());
    assert_eq!(page2_data["manifest"], two_manifest);
    assert!(warning(&page2, "RESULTS_LIMITED").is_none());
    assert!(
        metadata_free_size(&page2) + 256 <= step_budget,
        "final page 2 must fit within budget + headroom"
    );

    let combined = vec![
        page1_data["items"][0].clone(),
        page2_data["items"][0].clone(),
    ];
    assert_eq!(combined, two_items);
}

const IDEA_A: &str = "idea-0000000000000000000000a0";
const IDEA_B: &str = "idea-0000000000000000000000b0";
const REVIEW_ID: &str = "rev-0000000000000000000000c0";
/// B's proposal sorts before A's, so a page that ends inside them holds the wrong one first.
const PROPOSAL_B: &str = "prp-000000000000000000000001";
const PROPOSAL_A: &str = "prp-000000000000000000000002";

/// A store of two ideas, both reworded and applied in one review, under the fixed ids above.
async fn reworded_store() -> Fx {
    let drawn = Fx::new();
    let ids = drawn.capture(&STATEMENTS[..2]).await;
    let reword = |idea: &str, statement: &str| json!({ "decide": "reword", "idea": idea, "version": 1, "statement": statement, "reason": "Clearer." });
    let staged = drawn
        .agent(
            "ideas-review-stage",
            json!({ "review": "new", "proposals": [
                reword(&ids[0], "Oil wooden handles once each winter."),
                reword(&ids[1], "Sharpen the hoe before you first weed."),
            ] }),
        )
        .await;
    let review = data(&staged)["review"].as_str().unwrap();
    let applied = drawn
        .person(
            "ideas-review-apply",
            json!({ "review": review, "part": "*", "digest": data(&staged)["digest"] }),
        )
        .await;
    assert_eq!(data(&applied)["applied"]["reword"], 2, "{applied}");
    let (items, _) = export_all(&drawn, 1000).await;
    let proposal_of = |idea: &str| {
        items
            .iter()
            .find(|i| i["kind"] == "proposal" && i["body"]["idea"] == idea)
            .unwrap()["id"]
            .as_str()
            .unwrap()
    };
    let mut text = json!(items).to_string();
    for (from, to) in [
        (proposal_of(&ids[0]), PROPOSAL_A),
        (proposal_of(&ids[1]), PROPOSAL_B),
        (review, REVIEW_ID),
        (&ids[0], IDEA_A),
        (&ids[1], IDEA_B),
    ] {
        text = text.replace(from, to);
    }
    let fixed: Value = serde_json::from_str(&text).unwrap();
    let store = Fx::new();
    let imported = store
        .person("ideas-import", json!({ "items": fixed }))
        .await;
    assert_eq!(
        data(&imported)["added"],
        json!({ "idea": 2, "wording": 4, "review": 1, "proposal": 2 })
    );
    store
}

/// The import input of one exported page, with its manifest when it is the last.
fn page_input(page: &Value) -> Value {
    let mut input = json!({ "items": page["items"] });
    if let Some(manifest) = page.get("manifest") {
        input["manifest"] = manifest.clone();
    }
    input
}

/// The ids an import says wait, sorted, after checking its count.
fn waiting(result: &Value) -> Vec<String> {
    let waiting = &data(result)["waiting"];
    let mut ids: Vec<String> = serde_json::from_value(waiting["ids"].clone()).unwrap();
    assert_eq!(waiting["count"], ids.len(), "{result}");
    ids.sort();
    ids
}

#[tokio::test]
async fn pages_whose_records_need_each_other_restore_in_rounds() {
    let first = reworded_store().await;
    let pages = export_pages(&first, 6).await;
    let ids: Vec<Vec<&str>> = pages
        .iter()
        .map(|page| {
            let items = page["items"].as_array().unwrap();
            items.iter().map(|i| i["id"].as_str().unwrap()).collect()
        })
        .collect();
    let wordings = [IDEA_A, IDEA_B].map(|idea| [format!("{idea}.1"), format!("{idea}.2")]);
    assert_eq!(
        ids,
        [
            vec![
                IDEA_A,
                IDEA_B,
                &wordings[0][0],
                &wordings[0][1],
                &wordings[1][0],
                &wordings[1][1]
            ],
            vec![REVIEW_ID, PROPOSAL_B, PROPOSAL_A],
        ]
    );

    let second = Fx::new();
    // Page 1: the second wordings wait for the proposals of page 2; the rest is written.
    let one = second.person("ideas-import", page_input(&pages[0])).await;
    assert_eq!(
        waiting(&one),
        [wordings[0][1].clone(), wordings[1][1].clone()]
    );
    assert_eq!(data(&one)["added"]["idea"], 2);
    assert_eq!(data(&one)["added"]["wording"], 2);
    assert_eq!(data(&one)["affirmed"], 0);
    let warned = warning(&one, "RECORDS_WAITING").expect("a RECORDS_WAITING warning");
    assert_eq!(warned["details"], json!({ "count": 2 }));
    assert!(
        warned["message"]
            .as_str()
            .unwrap()
            .contains("import the remaining pages, then this one again"),
        "{warned}"
    );
    // Page 2: nothing waits, but the store does not match until page 1 is imported again.
    let two = second.person("ideas-import", page_input(&pages[1])).await;
    assert!(waiting(&two).is_empty(), "{two}");
    assert!(warning(&two, "RECORDS_WAITING").is_none(), "{two}");
    assert_eq!(data(&two)["added"]["proposal"], 2);
    assert_eq!(data(&two)["matches"], false);
    // The second round.
    let one = second.person("ideas-import", page_input(&pages[0])).await;
    assert!(waiting(&one).is_empty(), "{one}");
    assert_eq!(data(&one)["added"]["wording"], 2);
    assert_eq!(data(&one)["same"]["wording"], 2);
    assert_eq!(data(&one)["affirmed"], 2);
    let two = second.person("ideas-import", page_input(&pages[1])).await;
    assert_eq!(data(&two)["matches"], true);

    let manifest = &pages[1]["manifest"];
    let (_, again) = export_all(&second, 6).await;
    assert_eq!(again["digest"], manifest["digest"]);
    assert_eq!(again["counts"], manifest["counts"]);
}

#[tokio::test]
async fn a_record_whose_parent_never_arrives_waits_and_is_never_written() {
    let (mut items, _) = export_all(&reworded_store().await, 1000).await;
    // Without the review its proposals wait, and so do the wordings those proposals made.
    items.retain(|item| item["kind"] != "review");
    let expected = [
        format!("{IDEA_A}.2"),
        format!("{IDEA_B}.2"),
        PROPOSAL_B.to_owned(),
        PROPOSAL_A.to_owned(),
    ];
    let second = Fx::new();
    for (round, added) in [(1, 2), (2, 0)] {
        let imported = second
            .person("ideas-import", json!({ "items": items }))
            .await;
        assert_eq!(waiting(&imported), expected, "round {round}");
        assert_eq!(data(&imported)["added"]["idea"], added);
        assert_eq!(data(&imported)["added"]["wording"], added);
        assert_eq!(data(&imported)["unaffirmed"]["count"], 0);
        let message = warning(&imported, "RECORDS_WAITING").unwrap()["message"].clone();
        // With nothing new added, the warning says why instead of only asking for a retry.
        assert_eq!(
            message
                .as_str()
                .unwrap()
                .contains("their parents are not in the pages imported so far or cannot be read"),
            added == 0,
            "round {round}: {message}"
        );
        let (stored, _) = export_all(&second, 1000).await;
        assert_eq!(stored.len(), 4, "round {round}: {stored:?}");
        assert!(
            stored
                .iter()
                .all(|item| !expected.iter().any(|id| item["id"] == id.as_str())),
            "round {round}: {stored:?}"
        );
    }
}

/// #3417: whether a parent exists is not told to a writer who may not read it.
#[tokio::test]
async fn a_missing_parent_and_an_unreadable_parent_give_the_same_answer() {
    let (items, _) = export_all(&reworded_store().await, 1000).await;
    let of = |id: &str| -> Vec<Value> {
        let found = items.iter().filter(|item| item["id"] == id);
        found.cloned().collect()
    };
    let child = of(&format!("{IDEA_A}.1"));
    let mut answers = Vec::new();
    for parent_exists in [false, true] {
        let mut fx = Fx::with(&config_with(""));
        if parent_exists {
            let private = fx
                .person("ideas-import", json!({ "items": of(IDEA_A) }))
                .await;
            assert_eq!(data(&private)["added"]["idea"], 1, "{private}");
        }
        std::fs::write(
            fx.path("umbel.toml"),
            config_with("").replace("local_id = \"ada\"", "local_id = \"bo\""),
        )
        .unwrap();
        fx.at(NOW + 1_000);
        // Twice: the second import adds nothing either, and says so the same way.
        for _ in 0..2 {
            let imported = fx.person("ideas-import", json!({ "items": child })).await;
            assert_eq!(waiting(&imported), [format!("{IDEA_A}.1")]);
            answers.push(json!([imported["data"], imported["warnings"]]));
        }
    }
    assert!(answers.iter().all(|a| *a == answers[0]), "{answers:?}");
}

/// The host answers a parent id it cannot accept with the same code as a missing parent.
#[tokio::test]
async fn a_malformed_parent_still_stops_an_import_that_went_past_a_missing_one() {
    let (items, _) = export_all(&reworded_store().await, 1000).await;
    let of = |id: &str| items.iter().find(|item| item["id"] == id).unwrap().clone();
    let mut malformed = of(PROPOSAL_A);
    malformed["body"]["idea"] = Value::Null;
    malformed["body"]["keep"] = json!("idea\n");
    let fx = Fx::new();
    let refused = fx
        .person(
            "ideas-import",
            json!({ "items": [of(&format!("{IDEA_A}.1")), of(REVIEW_ID), malformed] }),
        )
        .await;
    assert_eq!(code(&refused), "SERVICE_UNAVAILABLE", "{refused}");
    assert_eq!(
        refused["error"]["details"]["host"],
        "RECORD_ACCESS_TARGET_INVALID"
    );
    // The record with a missing parent did not stop it: the review after it was written.
    let (stored, _) = export_all(&fx, 1000).await;
    assert_eq!(stored, [of(REVIEW_ID)]);
}

/// `n` archive wordings of an idea no store holds, each about `offered` missing candidates.
fn orphans(n: u64, offered: u64) -> Vec<Value> {
    let candidates: Vec<Value> = (1..=offered)
        .map(|n| json!({ "idea": IDEA_B, "n": n }))
        .collect();
    let stub = support::stub::Stub::default();
    stub.call(
        "ideas-capture",
        json!({ "ideas": [{ "statement": STATEMENTS[0], "type": "principle", "said": "person" }] }),
    );
    let exported = stub.call("ideas-export", json!({}));
    let wording = data(&exported)["items"][1].clone();
    (1..=n)
        .map(|n| {
            let mut item = wording.clone();
            item["id"] = json!(format!("{IDEA_A}.{n}"));
            item["body"]["idea"] = json!(IDEA_A);
            item["body"]["n"] = json!(n);
            item["body"]["offered"] = json!(candidates);
            item
        })
        .collect()
}

#[test]
fn waiting_counts_every_record_and_lists_at_most_a_hundred() {
    let stub = support::stub::Stub::default();
    let imported = stub.person("ideas-import", json!({ "items": orphans(101, 0) }));
    let waiting = &data(&imported)["waiting"];
    assert_eq!(waiting["count"], 101);
    assert_eq!(waiting["ids"].as_array().unwrap().len(), 100);
}

/// A put names at most 16 parents. Named with only some of them, a record could be written with
/// the rest unchecked, if the one that was missing arrived before the put (#3417).
#[test]
fn a_record_with_more_parents_than_a_put_names_is_not_put_while_one_is_missing() {
    let stub = support::stub::Stub::default();
    let imported = stub.person("ideas-import", json!({ "items": orphans(1, 17) }));
    assert_eq!(data(&imported)["waiting"]["count"], 1, "{imported}");
    assert!(
        stub.state.lock().unwrap().writes.is_empty(),
        "nothing is put"
    );
    // A record already stored is still compared, not said to wait.
    let mut item = orphans(1, 17).remove(0);
    let key = (
        "wording".to_owned(),
        item["id"].as_str().unwrap().to_owned(),
    );
    let stored = item["body"].clone();
    stub.state.lock().unwrap().records.insert(key, stored);
    let same = stub.person("ideas-import", json!({ "items": [item] }));
    item["body"]["tags"] = json!(["handles"]);
    let differs = stub.person("ideas-import", json!({ "items": [item] }));
    assert_eq!(data(&same)["same"]["wording"], 1, "{same}");
    assert_eq!(data(&differs)["differs"]["count"], 1, "{differs}");
    for compared in [&same, &differs] {
        assert_eq!(data(compared)["waiting"]["count"], 0, "{compared}");
    }
    assert!(stub.state.lock().unwrap().writes.is_empty());
}

/// As with few parents, an id the host cannot accept stops the import, wherever it stands.
#[tokio::test]
async fn a_malformed_parent_among_many_still_stops_the_import() {
    let mut items = orphans(1, 17);
    items[0]["body"]["offered"][16]["idea"] = json!("idea\n");
    let refused = Fx::new()
        .person("ideas-import", json!({ "items": items }))
        .await;
    assert_eq!(code(&refused), "SERVICE_UNAVAILABLE", "{refused}");
    assert_eq!(
        refused["error"]["details"]["host"],
        "RECORD_ACCESS_TARGET_INVALID"
    );
}

#[tokio::test]
async fn export_rejects_malformed_after_cursors_as_validation_error() {
    let fx = Fx::new();
    fx.capture(&["Mulch.", "Prune."]).await;

    // A cursor from a different find order (`recent`) is not valid for export's `id` order.
    let recent_page = fx
        .agent("ideas-find", json!({ "order": "recent", "limit": 1 }))
        .await;
    let wrong_order_cursor = format!("1:{}", data(&recent_page)["next"].as_str().unwrap());

    for bad in ["1:zzz", "9:", "x", wrong_order_cursor.as_str()] {
        let refused = fx.operator("ideas-export", json!({ "after": bad })).await;
        assert_eq!(code(&refused), "VALIDATION_ERROR", "after={bad}: {refused}");
        assert_eq!(
            refused["error"]["details"]["field"], "after",
            "after={bad}: {refused}"
        );
    }

    // Empty space also validates the inner cursor rather than reporting a service fault.
    let empty = Fx::new();
    let refused = empty
        .operator("ideas-export", json!({ "after": "1:zzz" }))
        .await;
    assert_eq!(code(&refused), "VALIDATION_ERROR", "{refused}");
    assert_eq!(refused["error"]["details"]["field"], "after", "{refused}");
}

#[test]
fn export_maps_only_invalid_cursor_host_errors_and_preserves_service_faults() {
    use umbel_sdk::umbel_store::lane::{
        FindPage, LaneRecord, MatchPage, RecordFind, RecordMatch, Standing,
    };
    use umbel_sdk::{
        CallContext, ClockServices, ConfigServices, ContentServices, ContentWriteServices, Cx,
        DeriveServices, DocumentServices, DocumentWriteServices, EventServices, GraphServices,
        GraphWriteServices, HostError, IndexServices, IndexWriteServices, LogServices,
        MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices, Plugin,
        RandomServices, ReaderServices, RecordServices, RecordWriteServices,
    };

    struct FailFind(HostError);
    impl ConfigServices for FailFind {}
    impl LogServices for FailFind {}
    impl PackServices for FailFind {}
    impl EventServices for FailFind {}
    impl ClockServices for FailFind {}
    impl RandomServices for FailFind {}
    impl ContentServices for FailFind {}
    impl ContentWriteServices for FailFind {}
    impl DeriveServices for FailFind {}
    impl DocumentServices for FailFind {}
    impl DocumentWriteServices for FailFind {}
    impl GraphServices for FailFind {}
    impl GraphWriteServices for FailFind {}
    impl IndexServices for FailFind {}
    impl IndexWriteServices for FailFind {}
    impl MaintenanceServices for FailFind {}
    impl MemoryServices for FailFind {}
    impl MemoryWriteServices for FailFind {}
    impl ReaderServices for FailFind {}
    impl RecordWriteServices for FailFind {}
    impl RecordServices for FailFind {
        fn record_read(
            &self,
            _space: &str,
            _kind: &str,
            _id: &str,
            _standings: &[Standing],
            _verified_only: bool,
        ) -> Result<Option<LaneRecord>, HostError> {
            Err(self.0.clone())
        }

        fn record_find(&self, _space: &str, _query: &RecordFind) -> Result<FindPage, HostError> {
            Err(self.0.clone())
        }

        fn record_match(&self, _space: &str, _query: &RecordMatch) -> Result<MatchPage, HostError> {
            Err(self.0.clone())
        }
    }

    let call = |error: HostError, input: Value| {
        let mut cx = Cx::new(
            CallContext {
                command: "ideas-export".to_owned(),
                trace_id: "t".to_owned(),
                space: Some("main".to_owned()),
                spaces: vec!["main".to_owned()],
                actor_kind: "human".to_owned(),
                actor_id: Some("ada".to_owned()),
                on_behalf_of: Some("ada".to_owned()),
                interface: "cli".to_owned(),
                ..CallContext::default()
            },
            FailFind(error),
        );
        umbel_plugin_ideas::plugin()
            .handle("ideas-export", input, &mut cx)
            .into_value()
    };

    let bad_cursor = HostError::Invalid(
        "RECORD_QUERY_INVALID: after is not a cursor this query's order gave".to_owned(),
    );
    let mapped = call(bad_cursor.clone(), json!({ "after": "1:zzz" }));
    assert_eq!(code(&mapped), "VALIDATION_ERROR", "{mapped}");
    assert_eq!(mapped["error"]["details"]["field"], "after", "{mapped}");

    // Without a caller-supplied inner cursor, even a cursor-worded host refusal stays a service fault.
    let no_inner = call(bad_cursor, json!({ "after": "1:" }));
    assert_eq!(code(&no_inner), "SERVICE_UNAVAILABLE", "{no_inner}");
    assert_eq!(
        no_inner["error"]["details"]["host"], "RECORD_QUERY_INVALID",
        "{no_inner}"
    );

    let other_query = call(
        HostError::Invalid("RECORD_QUERY_INVALID: limit must be 1 to 200".to_owned()),
        json!({ "after": "1:zzz" }),
    );
    assert_eq!(code(&other_query), "SERVICE_UNAVAILABLE", "{other_query}");
    assert_eq!(
        other_query["error"]["details"]["host"], "RECORD_QUERY_INVALID",
        "{other_query}"
    );

    let stale = call(
        HostError::Invalid("RECORD_LANE_STALE: rebuilding".to_owned()),
        json!({ "after": "1:zzz" }),
    );
    assert_eq!(code(&stale), "SERVICE_UNAVAILABLE", "{stale}");
    assert_eq!(
        stale["error"]["details"]["host"], "RECORD_LANE_STALE",
        "{stale}"
    );
    assert_eq!(stale["error"]["retryable"], true, "{stale}");

    let busy = call(
        HostError::Busy("store locked".to_owned()),
        json!({ "after": "1:zzz" }),
    );
    assert_eq!(code(&busy), "SERVICE_UNAVAILABLE", "{busy}");
    assert_eq!(busy["error"]["details"]["host"], "STORE_BUSY", "{busy}");
    assert_eq!(busy["error"]["retryable"], true, "{busy}");

    let denied = call(
        HostError::NotGranted("missing grant".to_owned()),
        json!({ "after": "1:zzz" }),
    );
    assert_eq!(code(&denied), "FORBIDDEN", "{denied}");
    assert_eq!(
        denied["error"]["details"]["host"], "NOT_GRANTED",
        "{denied}"
    );
}
