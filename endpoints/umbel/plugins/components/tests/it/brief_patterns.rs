//! Patterns in `components-brief` and `components-open` (amendments A31.5, A31.6, A31.8):
//! Job 2 (`02-brief-with-patterns`), compact links with `out-of-context` preservation,
//! cross-library pattern ownership in `libraries`, `known` pattern statement ids, `detail: "api"`,
//! `minimum_basis`, Phase 0.4 shedding order (Step 5b `patternCustomize`, Step 10b `patternKeep`,
//! Step 13 `patterns`), and `render: "text"` quoting.

use crate::support;
use serde_json::{Value, json};
use support::*;

fn add_desktop_claiming_example_select(pack: &mut Pack) {
    let mut rec = record("desk-select", "Desktop-only select implementation.");
    rec["format"] = json!(2);
    rec["patterns"] = json!([{
        "library": "example",
        "pattern": "select",
        "contexts": {
            "viewport": { "minWidth": 1024 },
            "reason": "Used only in the desktop console."
        },
        "keep": [
            { "id": "pattern.select.named", "basis": "verified" },
            { "id": "pattern.select.escape-closes", "basis": "verified" },
            { "id": "pattern.select.fits-narrow", "basis": "out-of-context", "reason": "Used only in the desktop console." },
            { "id": "pattern.select.concise-labels", "basis": "ungated" }
        ]
    }]);
    pack.set_json("data/desktop/components/desk-select.json", &rec);
    pack.set_json(
        "rules/desktop.json",
        &json!({ "format": 2, "library": "desktop", "rules": [] }),
    );
    pack.set_json(
        "data/desktop/library.json",
        &json!({
            "format": 2,
            "library": "desktop",
            "title": "Desktop components",
            "package": { "name": "desktop-components", "version": "1.0.0" },
            "prefix": "desk-",
            "digest": "",
            "rules": "",
            "components": [{
                "tag": "desk-select",
                "summary": "Desktop-only select implementation.",
                "status": "stable",
                "digest": ""
            }],
            "patterns": [],
            "copies": []
        }),
    );
    pack.regenerate("desktop");
}

#[tokio::test]
async fn job_02_brief_with_patterns_compact_links_dedup_and_known() {
    // Step 1: two components of two patterns -> compact string links and two content.patterns entries.
    let fx = Pack::example().host();
    let two = fx
        .brief(json!({ "tags": ["example-select", "example-field"] }))
        .await;
    let d = data(&two);
    assert_eq!(d["content"]["trust"], "content");
    assert_eq!(d["unknown"], json!([]));
    assert_eq!(entry(&two, "example-select")["patterns"], json!(["select"]));
    assert_eq!(entry(&two, "example-field")["patterns"], json!(["field"]));
    let pats = d["content"]["patterns"].as_array().unwrap();
    assert_eq!(pats.len(), 2);
    // First-referenced order: select, then field.
    assert_eq!(pats[0]["library"], "example");
    assert_eq!(pats[0]["pattern"], "select");
    assert_eq!(pats[1]["library"], "example");
    assert_eq!(pats[1]["pattern"], "field");

    // Step 2: two components implementing the SAME pattern bring its statements once.
    let mut pack = Pack::example();
    let select_patterns = pack.json(&record_path("select"))["patterns"].clone();
    pack.edit(&record_path("dropdown"), |rec| {
        rec["patterns"] = select_patterns;
    });
    pack.regenerate("example");
    let dedup_fx = pack.host();
    let shared = dedup_fx
        .brief(json!({ "tags": ["example-select", "example-dropdown"] }))
        .await;
    let pats = data(&shared)["content"]["patterns"].as_array().unwrap();
    assert_eq!(pats.len(), 1);
    assert_eq!(pats[0]["library"], "example");
    assert_eq!(pats[0]["pattern"], "select");
    assert_eq!(pats[0]["keep"][0]["id"], "pattern.select.named");
    assert!(pats[0]["keep"][0]["text"].is_string());
    assert_eq!(pats[0]["customize"][0]["id"], "pattern.select.option-order");
    assert!(pats[0]["customize"][0]["text"].is_string());

    // Step 3: `known` omits `text` without losing `id` (both qualified and bare in single-library brief).
    let with_known = fx
        .brief(json!({
            "tags": ["example-select"],
            "known": ["example/pattern.select.named", "pattern.select.option-order"]
        }))
        .await;
    let pat = &data(&with_known)["content"]["patterns"][0];
    assert_eq!(pat["keep"][0]["id"], "pattern.select.named");
    assert!(pat["keep"][0].get("text").is_none());
    assert!(pat["keep"][1]["text"].is_string());
    assert_eq!(pat["customize"][0]["id"], "pattern.select.option-order");
    assert!(pat["customize"][0].get("text").is_none());
    // `known` statements are never recorded in `omitted`.
    assert!(
        !data(&with_known)["omitted"]
            .to_string()
            .contains("pattern.select.named")
    );
}

#[tokio::test]
async fn cross_library_pattern_owner_joins_envelope_and_out_of_context_uses_object_link() {
    let mut pack = Pack::example();
    add_desktop_claiming_example_select(&mut pack);
    let fx = pack.host();

    // Briefing `desk-select` alone pulls cross-library owner `example` into `libraries` and
    // emits the object link form preserving `contexts` and `outOfContext`.
    let single = fx.brief(json!({ "tags": ["desk-select"] })).await;
    let lib_ids: Vec<&str> = data(&single)["libraries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["library"].as_str().unwrap())
        .collect();
    assert_eq!(lib_ids, ["desktop", "example"]);
    let link = &entry(&single, "desk-select")["patterns"][0];
    assert_eq!(link["pattern"], "example/select");
    assert_eq!(link["contexts"]["viewport"]["minWidth"], 1024);
    assert_eq!(
        link["outOfContext"],
        json!([{
            "id": "pattern.select.fits-narrow",
            "reason": "Used only in the desktop console."
        }])
    );
    assert_eq!(data(&single)["content"]["patterns"][0]["pattern"], "select");

    // Multi-library brief qualifies same-library compact links too (`example/select`).
    let both = fx
        .brief(json!({ "tags": ["example-select", "desk-select"] }))
        .await;
    assert_eq!(
        entry(&both, "example-select")["patterns"],
        json!(["example/select"])
    );
    assert_eq!(
        entry(&both, "desk-select")["patterns"][0]["pattern"],
        "example/select"
    );
    assert_eq!(
        data(&both)["content"]["patterns"].as_array().unwrap().len(),
        1
    );

    // `minimum_basis = "verified"` omits authored pattern text (`customize` + ungated `keep`)
    // while keeping `outOfContext` + `reason` + `contexts` visible on `desk-select`.
    let mut cfg = toml::Table::new();
    cfg.insert("minimum_basis".to_owned(), "verified".into());
    let verified_fx = pack.host_with(cfg);
    let strict = verified_fx.brief(json!({ "tags": ["desk-select"] })).await;
    let link = &entry(&strict, "desk-select")["patterns"][0];
    assert_eq!(link["outOfContext"][0]["id"], "pattern.select.fits-narrow");
    assert!(link["outOfContext"][0]["reason"].is_string());
    assert!(link["contexts"]["reason"].is_string());
    let pat = &data(&strict)["content"]["patterns"][0];
    assert!(pat.get("customize").is_none());
    let keep_ids: Vec<&str> = pat["keep"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        keep_ids,
        [
            "pattern.select.named",
            "pattern.select.escape-closes",
            "pattern.select.fits-narrow"
        ]
    );
    let min_basis = data(&strict)["omitted"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["reason"] == "minimum-basis")
        .unwrap();
    // 1 ungated keep + 1 customize = 2 pattern facts omitted (desk-select itself has 0 component facts below verified).
    assert_eq!(min_basis["facts"], 2);
}

#[tokio::test]
async fn phase_04_shedding_order_sheds_customize_before_usage_and_keep_after_rule_text() {
    // Give `select` three customize statements so Step 5b shrinks total bytes more than the
    // callable per-pattern `omitted` entry it adds, letting the sweep land squarely on Step 5b.
    let mut pack = Pack::example();
    pack.edit("data/example/patterns/select.json", |pat| {
        pat["customize"] = json!([
            {
                "id": "pattern.select.option-order",
                "text": "Order options by the user's most likely choice or natural sequence so common choices appear first."
            },
            {
                "id": "pattern.select.width",
                "text": "Size the trigger to the longest expected option label without forcing truncation on standard viewports."
            },
            {
                "id": "pattern.select.placeholder",
                "text": "Provide a neutral prompt when no option is preselected so the user knows a choice is required."
            }
        ]);
    });
    pack.regenerate("example");
    let fx = pack.host();
    let full = fx
        .brief(json!({ "tags": ["example-select", "example-field"], "detail": "full" }))
        .await;
    let full_bytes = result_bytes(&full);

    let mut saw_customize_before_usage = false;
    let mut saw_keep_after_rule_text_before_a11y = false;
    let mut saw_step_13_patterns_link_shed = false;

    let mut target = full_bytes.saturating_sub(20);
    while target >= 1_024 {
        let res = fx
            .brief(json!({
                "tags": ["example-select", "example-field"],
                "detail": "full",
                "maxBytes": target
            }))
            .await;
        if res["success"] == false {
            break;
        }
        assert!(result_bytes(&res) <= target);
        let d = data(&res);
        let omitted = d["omitted"].as_array().unwrap();
        let comp_omitted = omitted
            .iter()
            .find(|o| o["reason"] == "budget" && o.get("pattern").is_none());
        let pat_omitted: Vec<&Value> = omitted
            .iter()
            .filter(|o| o["reason"] == "budget" && o.get("pattern").is_some())
            .collect();

        let comp_sections: Vec<&str> = comp_omitted
            .and_then(|o| o["sections"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let comp_pieces: Vec<&str> = comp_omitted
            .and_then(|o| o["pieces"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();

        let customize_shed = pat_omitted.iter().any(|o| {
            o["pieces"]
                .as_array()
                .is_some_and(|p| p.contains(&json!("patternCustomize")))
        });
        let keep_shed = pat_omitted.iter().any(|o| {
            o["pieces"]
                .as_array()
                .is_some_and(|p| p.contains(&json!("patternKeep")))
        });

        // Invariant: if `usage` is shed, `patternCustomize` MUST already be shed.
        if comp_sections.contains(&"usage") {
            assert!(
                customize_shed,
                "usage shed before patternCustomize at {target}: {omitted:?}"
            );
        }
        // Invariant: if `patternCustomize` is shed and `usage` is NOT yet shed, `declaredAttributes` is already shed.
        if customize_shed && !comp_sections.contains(&"usage") {
            assert!(
                comp_pieces.contains(&"declaredAttributes"),
                "patternCustomize shed before declaredAttributes at {target}: {omitted:?}"
            );
            saw_customize_before_usage = true;
            // Verify per-pattern entry is directly callable via `components-pattern-open`.
            let open_spec = &pat_omitted[0]["open"];
            assert_eq!(open_spec["command"], "components-pattern-open");
            assert_eq!(open_spec["sections"], json!(["customize"]));
            let recovered = fx
                .pattern_open(json!({
                    "library": open_spec["library"],
                    "pattern": open_spec["pattern"],
                    "sections": open_spec["sections"],
                }))
                .await;
            assert_eq!(recovered["success"], true, "{recovered}");
        }

        // Invariant: if `a11y` is shed, `patternKeep` MUST already be shed.
        if comp_sections.contains(&"a11y") {
            assert!(
                keep_shed,
                "a11y shed before patternKeep at {target}: {omitted:?}"
            );
        }
        // Invariant: if `patternKeep` is shed and `a11y` is NOT yet shed, `ruleText` is already shed and component `patterns` links stay.
        if keep_shed && !comp_sections.contains(&"a11y") {
            assert!(
                comp_pieces.contains(&"ruleText"),
                "patternKeep shed before ruleText at {target}: {omitted:?}"
            );
            assert!(d["content"].get("patterns").is_none());
            assert!(entry(&res, "example-select").get("patterns").is_some());
            saw_keep_after_rule_text_before_a11y = true;
        }

        // Step 13 sheds component `patterns` links and names `"patterns"` for `components-open`.
        if comp_sections.contains(&"patterns") {
            assert!(entry(&res, "example-select").get("patterns").is_none());
            let open_secs = comp_omitted.unwrap()["open"]["sections"]
                .as_array()
                .unwrap();
            assert!(open_secs.contains(&json!("patterns")));
            // Recover via `components-open { sections: ["patterns"] }`.
            let opened = fx
                .open(json!({ "tag": "example-select", "sections": ["patterns"] }))
                .await;
            assert_eq!(
                data(&opened)["content"]["component"]["patterns"],
                json!(["select"])
            );
            saw_step_13_patterns_link_shed = true;
        }

        target = target.saturating_sub(30);
    }

    assert!(
        saw_customize_before_usage,
        "never observed Step 5b before usage"
    );
    assert!(
        saw_keep_after_rule_text_before_a11y,
        "never observed Step 10b after ruleText and before a11y"
    );
    assert!(
        saw_step_13_patterns_link_shed,
        "never observed Step 13 shedding component patterns links"
    );
}

#[tokio::test]
async fn render_text_quotes_out_of_context_patterns_and_omitted_pattern_open() {
    let mut pack = Pack::example();
    add_desktop_claiming_example_select(&mut pack);
    let fx = pack.host();

    let text_res = fx
        .brief(json!({
            "tags": ["desk-select"],
            "known": ["example/pattern.select.named"],
            "render": "text"
        }))
        .await;
    let block = data(&text_res)["text"].as_str().unwrap();
    assert!(block.contains("[patterns example/select]\n"), "{block}");
    assert!(
        block.contains("> example/select contexts: Used only in the desktop console.\n"),
        "{block}"
    );
    assert!(
        block.contains(
            "> pattern.select.fits-narrow (out-of-context): Used only in the desktop console.\n"
        ),
        "{block}"
    );
    assert!(
        block.contains("[pattern example/select stable]\n"),
        "{block}"
    );
    assert!(
        block.contains("> keep pattern.select.named: (known)\n"),
        "{block}"
    );
    assert!(
        block.contains("> customize pattern.select.option-order: "),
        "{block}"
    );

    // `detail: "api"` with `render: "text"` emits `components-pattern-open` in omitted header.
    let api_text = fx
        .brief(json!({
            "tags": ["example-select"],
            "detail": "api",
            "render": "text"
        }))
        .await;
    let block = data(&api_text)["text"].as_str().unwrap();
    assert!(
        block.contains("[left out of a brief: example/select (patterns); components-pattern-open returns them]\n"),
        "{block}"
    );
}

#[tokio::test]
async fn brief_patterns_edge_cases_deprecated_multi_known_api_open_skip_and_consumer_render() {
    // 1. Deprecated pattern (`replacedBy`) in JSON and `render: "text"`.
    let mut dep = Pack::example();
    dep.edit("data/example/patterns/select.json", |pat| {
        pat["status"] = json!("deprecated");
        pat["replacedBy"] = json!("field");
    });
    dep.edit("data/example/library.json", |cat| {
        for pat in cat["patterns"].as_array_mut().unwrap() {
            if pat["pattern"] == "select" {
                pat["status"] = json!("deprecated");
                pat["replacedBy"] = json!("field");
            }
        }
    });
    dep.regenerate("example");
    let dep_fx = dep.host();
    let dep_json = dep_fx.brief(json!({ "tags": ["example-select"] })).await;
    assert_eq!(
        data(&dep_json)["content"]["patterns"][0]["status"],
        "deprecated"
    );
    assert_eq!(
        data(&dep_json)["content"]["patterns"][0]["replacedBy"],
        "field"
    );
    let dep_text = dep_fx
        .brief(json!({ "tags": ["example-select"], "render": "text" }))
        .await;
    assert!(
        data(&dep_text)["text"]
            .as_str()
            .unwrap()
            .contains("[pattern example/select deprecated replaced-by field]\n")
    );

    // 2. Multi-library `known`: bare pattern statement id matches nothing; `<lib>/<id>` matches.
    let mut multi = Pack::example();
    add_desktop_claiming_example_select(&mut multi);
    let multi_fx = multi.host();
    let known_multi = multi_fx
        .brief(json!({
            "tags": ["example-select", "desk-select"],
            "known": ["pattern.select.named", "example/pattern.select.escape-closes"]
        }))
        .await;
    let keep = data(&known_multi)["content"]["patterns"][0]["keep"]
        .as_array()
        .unwrap();
    assert!(
        keep[0]["text"].is_string(),
        "bare id must not match in multi-library brief"
    );
    assert!(
        keep[1].get("text").is_none(),
        "qualified id must match in multi-library brief"
    );

    // 3. Cross-library `desk-select` under `detail: "api"` omits `example` from `libraries`
    //    because `content.patterns` is omitted, while `sections: ["patterns"]` overrides `detail: "api"`.
    let api_cross = multi_fx
        .brief(json!({ "tags": ["desk-select"], "detail": "api" }))
        .await;
    assert_eq!(
        data(&api_cross)["libraries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l["library"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["desktop"]
    );
    assert!(data(&api_cross)["content"].get("patterns").is_none());
    assert_eq!(data(&api_cross)["omitted"][0]["reason"], "detail");
    assert_eq!(data(&api_cross)["omitted"][0]["pattern"], "example/select");

    let override_api = multi_fx
        .brief(json!({
            "tags": ["desk-select"],
            "detail": "api",
            "sections": ["patterns"]
        }))
        .await;
    assert_eq!(
        data(&override_api)["content"]["patterns"][0]["pattern"],
        "select"
    );

    // 4. `components-open` with `sections: ["patterns"]` on `desk-select` preserves `outOfContext`
    //    and supports `skip` pagination on a multi-pattern component.
    let open_desk = multi_fx
        .open(json!({ "tag": "desk-select", "sections": ["patterns"] }))
        .await;
    assert_eq!(
        data(&open_desk)["content"]["component"]["patterns"][0]["outOfContext"][0]["id"],
        "pattern.select.fits-narrow"
    );

    let mut two_pat = Pack::example();
    let field_pat = two_pat.json(&record_path("field"))["patterns"][0].clone();
    two_pat.edit(&record_path("select"), |rec| {
        // Canonical order on `patterns` is ascending by `(library, pattern)`: `field` before `select`.
        rec["patterns"].as_array_mut().unwrap().insert(0, field_pat);
    });
    two_pat.regenerate("example");
    let skipped = two_pat
        .host()
        .open(json!({ "tag": "example-select", "sections": ["patterns"], "skip": 1 }))
        .await;
    assert_eq!(
        data(&skipped)["content"]["component"]["patterns"],
        json!(["select"])
    );

    // 5. Consumer omission alongside pattern omission in `render: "text"` emits no bogus
    //    `[left out to fit: ; components-open returns them]` header.
    let consumers = json!({
        "version": 1,
        "consumers": {
            "app": { "exclude_rules": ["example/field.labelling"] }
        }
    });
    let cons_fx = Pack::example().host_with_consumers(consumers);
    let cons_text = cons_fx
        .brief(json!({
            "tags": ["example-select"],
            "consumer": "app",
            "detail": "api",
            "render": "text"
        }))
        .await;
    let block = data(&cons_text)["text"].as_str().unwrap();
    assert!(
        block.contains("[omitted consumer app example/field.labelling]\n"),
        "{block}"
    );
    assert!(
        block.contains("[left out of a brief: example/select (patterns); components-pattern-open returns them]\n"),
        "{block}"
    );
    assert!(
        !block.contains("[left out to fit: ; components-open returns them]"),
        "consumer omission fell through: {block}"
    );
}

#[tokio::test]
async fn step_5b_never_increases_bytes_on_short_customize_and_keeps_phase_04_for_long() {
    // 1. Synthetic short-customize fixture (JSON and render: "text"): `example-select` and
    //    `example-field` each have a single short customize statement (< 215 B). Step 5b must not
    //    shed them alone (which would grow the serialized brief), while Step 10b (`patternKeep`)
    //    must still report both `patternCustomize` and `patternKeep` once `content.patterns` drops.
    let fx = Pack::example().host();
    for render in [None, Some("text")] {
        let mut base_req = json!({
            "tags": ["example-select", "example-field"],
            "detail": "full"
        });
        if let Some(mode) = render {
            base_req["render"] = json!(mode);
        }
        let full = fx.brief(base_req.clone()).await;
        let mut saw_usage_with_customize_kept = false;
        let mut saw_pattern_keep_reporting_customize = false;

        let mut target = result_bytes(&full).saturating_sub(1);
        while target >= 1_024 {
            let mut req = base_req.clone();
            req["maxBytes"] = json!(target);
            let res = fx.brief(req).await;
            if res["success"] == false {
                break;
            }
            let bytes = result_bytes(&res);
            assert!(bytes <= target, "render={render:?}: {bytes} > {target}");

            let d = data(&res);
            let omitted = d["omitted"].as_array().unwrap();
            let comp_sections: Vec<&str> = omitted
                .iter()
                .find(|o| o["reason"] == "budget" && o.get("pattern").is_none())
                .and_then(|o| o["sections"].as_array())
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let pat_omitted: Vec<&Value> = omitted
                .iter()
                .filter(|o| o["reason"] == "budget" && o.get("pattern").is_some())
                .collect();

            let has_only_customize = pat_omitted.iter().any(|o| {
                let pcs = o["pieces"].as_array().unwrap();
                pcs.contains(&json!("patternCustomize")) && !pcs.contains(&json!("patternKeep"))
            });
            assert!(
                !has_only_customize,
                "render={render:?}: Step 5b shed short customize alone at maxBytes={target}: {pat_omitted:?}"
            );

            if comp_sections.contains(&"usage") && pat_omitted.is_empty() {
                saw_usage_with_customize_kept = true;
                if render.is_none() {
                    let pats = d["content"]["patterns"].as_array().unwrap();
                    assert!(
                        pats.iter().all(|p| p.get("customize").is_some()),
                        "short customize must remain inline when Step 5b skips it"
                    );
                }
            }

            if pat_omitted.iter().any(|o| {
                let pcs = o["pieces"].as_array().unwrap();
                pcs == &vec![json!("patternCustomize"), json!("patternKeep")]
                    && o["open"]["sections"] == json!(["customize", "keep"])
            }) {
                saw_pattern_keep_reporting_customize = true;
            }

            target = bytes.saturating_sub(1);
        }
        assert!(
            saw_usage_with_customize_kept,
            "render={render:?}: expected usage to shed while short customize stayed inline"
        );
        assert!(
            saw_pattern_keep_reporting_customize,
            "render={render:?}: expected Step 10b to report both patternCustomize and patternKeep"
        );
    }

    // 2. Mixed fixture: `select` has long customize (> 215 B) while `field` keeps its short
    //    customize. Step 5b must shed ONLY `select` before `usage` (strictly shrinking the brief)
    //    while keeping `field`'s customize inline, and if `known` strips `select`'s customize text
    //    below the break-even threshold, Step 5b skips `select` too.
    let mut mixed = Pack::example();
    mixed.edit("data/example/patterns/select.json", |pat| {
        pat["customize"] = json!([
            {
                "id": "pattern.select.option-order",
                "text": "Order options by the user's most likely choice or natural sequence so common choices appear first."
            },
            {
                "id": "pattern.select.width",
                "text": "Size the trigger to the longest expected option label without forcing truncation on standard viewports."
            },
            {
                "id": "pattern.select.placeholder",
                "text": "Provide a neutral prompt when no option is preselected so the user knows a choice is required."
            }
        ]);
    });
    mixed.regenerate("example");
    let mixed_fx = mixed.host();
    let full = mixed_fx
        .brief(json!({ "tags": ["example-select", "example-field"], "detail": "full" }))
        .await;
    let mut saw_mixed_step_5b = false;
    let mut target = result_bytes(&full).saturating_sub(1);
    while target >= 1_024 {
        let res = mixed_fx
            .brief(json!({
                "tags": ["example-select", "example-field"],
                "detail": "full",
                "maxBytes": target
            }))
            .await;
        if res["success"] == false {
            break;
        }
        let bytes = result_bytes(&res);
        assert!(bytes <= target);
        let d = data(&res);
        let omitted = d["omitted"].as_array().unwrap();
        let comp_sections: Vec<&str> = omitted
            .iter()
            .find(|o| o["reason"] == "budget" && o.get("pattern").is_none())
            .and_then(|o| o["sections"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let pat_omitted: Vec<&Value> = omitted
            .iter()
            .filter(|o| o["reason"] == "budget" && o.get("pattern").is_some())
            .collect();
        if !comp_sections.contains(&"usage")
            && pat_omitted.len() == 1
            && pat_omitted[0]["pattern"] == "example/select"
            && pat_omitted[0]["pieces"] == json!(["patternCustomize"])
        {
            let pats = d["content"]["patterns"].as_array().unwrap();
            let select_pat = pats.iter().find(|p| p["pattern"] == "select").unwrap();
            let field_pat = pats.iter().find(|p| p["pattern"] == "field").unwrap();
            assert!(select_pat.get("customize").is_none());
            assert!(
                field_pat.get("customize").is_some(),
                "short customize on field must not be shed at Step 5b"
            );
            saw_mixed_step_5b = true;
        }
        target = bytes.saturating_sub(1);
    }
    assert!(
        saw_mixed_step_5b,
        "expected Step 5b to shed long select customize while keeping short field customize"
    );

    // When all of `select`'s customize statements are in `known`, only short `{"id":...}` stubs
    // remain (< 215 B), so Step 5b must not shed `select`'s customize either (including with
    // `includeProposed: true`, which adds `"includeProposed":true` to `omitted[].open`).
    let known_ids = json!([
        "pattern.select.option-order",
        "pattern.select.width",
        "pattern.select.placeholder"
    ]);
    for include_proposed in [false, true] {
        let full_known = mixed_fx
            .brief(json!({
                "tags": ["example-select"],
                "detail": "full",
                "known": known_ids,
                "includeProposed": include_proposed
            }))
            .await;
        let mut saw_known_usage_kept = false;
        let mut saw_known_pattern_keep = false;
        let mut target = result_bytes(&full_known).saturating_sub(1);
        while target >= 1_024 {
            let res = mixed_fx
                .brief(json!({
                    "tags": ["example-select"],
                    "detail": "full",
                    "known": known_ids,
                    "includeProposed": include_proposed,
                    "maxBytes": target
                }))
                .await;
            if res["success"] == false {
                break;
            }
            let bytes = result_bytes(&res);
            assert!(bytes <= target);
            let d = data(&res);
            let omitted = d["omitted"].as_array().unwrap();
            let comp_sections: Vec<&str> = omitted
                .iter()
                .find(|o| o["reason"] == "budget" && o.get("pattern").is_none())
                .and_then(|o| o["sections"].as_array())
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let pat_omitted: Vec<&Value> = omitted
                .iter()
                .filter(|o| o["reason"] == "budget" && o.get("pattern").is_some())
                .collect();
            assert!(
                !pat_omitted.iter().any(|o| {
                    let pcs = o["pieces"].as_array().unwrap();
                    pcs == &vec![json!("patternCustomize")]
                }),
                "known-shrunk customize (includeProposed={include_proposed}) must not be shed alone at maxBytes={target}: {pat_omitted:?}"
            );
            if comp_sections.contains(&"usage") && pat_omitted.is_empty() {
                saw_known_usage_kept = true;
            }
            if pat_omitted.iter().any(|o| {
                o["pieces"] == json!(["patternCustomize", "patternKeep"])
                    && o["open"]["sections"] == json!(["customize", "keep"])
            }) {
                saw_known_pattern_keep = true;
            }
            target = bytes.saturating_sub(1);
        }
        assert!(
            saw_known_usage_kept,
            "includeProposed={include_proposed}: expected usage to shed with known-shrunk customize kept inline"
        );
        assert!(
            saw_known_pattern_keep,
            "includeProposed={include_proposed}: expected Step 10b to report patternCustomize + patternKeep"
        );
    }

    // 3. Real `@lushly-dev/violet-elements` pack (`select`, `field`, `dialog.modal` patterns):
    //    for every pattern whose `customize` field is shorter than its callable `omitted` object,
    //    Step 5b must keep it inline rather than growing the brief; if Violet later adds a longer
    //    `customize` array, shedding it alone is allowed only when it strictly saves bytes.
    let violet = Pack::fast_af().host();
    let violet_full = violet
        .brief(json!({
            "tags": ["violet-select", "violet-text-field", "violet-dialog"],
            "detail": "full"
        }))
        .await;
    let violet_patterns = data(&violet_full)["content"]["patterns"]
        .as_array()
        .unwrap();
    let short_violet_patterns: Vec<String> = violet_patterns
        .iter()
        .filter_map(|p| {
            let customize = p.get("customize")?;
            let lib = p["library"].as_str()?;
            let pat = p["pattern"].as_str()?;
            let removed = serde_json::to_string(customize).unwrap().len() + ",\"customize\":".len();
            let omitted_obj = json!({
                "reason": "budget",
                "pattern": format!("{lib}/{pat}"),
                "sections": [],
                "pieces": ["patternCustomize"],
                "open": {
                    "command": "components-pattern-open",
                    "library": lib,
                    "pattern": pat,
                    "sections": ["customize"],
                }
            });
            let added = serde_json::to_string(&omitted_obj).unwrap().len() + 2;
            (removed <= added).then(|| format!("{lib}/{pat}"))
        })
        .collect();
    assert!(
        !short_violet_patterns.is_empty(),
        "expected at least one short-customize pattern in violet-elements"
    );

    let mut target = result_bytes(&violet_full).saturating_sub(1);
    let mut saw_violet_usage_shed = false;
    while target >= 2_048 {
        let res = violet
            .brief(json!({
                "tags": ["violet-select", "violet-text-field", "violet-dialog"],
                "detail": "full",
                "maxBytes": target
            }))
            .await;
        if res["success"] == false {
            break;
        }
        let bytes = result_bytes(&res);
        assert!(bytes <= target);
        let omitted = data(&res)["omitted"].as_array().unwrap();
        let comp_sections: Vec<&str> = omitted
            .iter()
            .find(|o| o["reason"] == "budget" && o.get("pattern").is_none())
            .and_then(|o| o["sections"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let pat_omitted: Vec<&Value> = omitted
            .iter()
            .filter(|o| o["reason"] == "budget" && o.get("pattern").is_some())
            .collect();
        for o in &pat_omitted {
            let pcs = o["pieces"].as_array().unwrap();
            let pat_id = o["pattern"].as_str().unwrap();
            if pcs.contains(&json!("patternCustomize")) && !pcs.contains(&json!("patternKeep")) {
                assert!(
                    !short_violet_patterns.iter().any(|s| s == pat_id),
                    "violet-elements short customize `{pat_id}` must not be shed alone at maxBytes={target}: {pat_omitted:?}"
                );
            }
        }
        if comp_sections.contains(&"usage")
            && !pat_omitted.iter().any(|o| {
                o["pieces"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("patternKeep"))
            })
        {
            saw_violet_usage_shed = true;
        }
        target = bytes.saturating_sub(1);
    }
    assert!(
        saw_violet_usage_shed,
        "expected violet-elements brief to shed usage without net-growing Step 5b omissions"
    );
}

/// Adds `empty-collection` with `collection-empty` (current rev1) and optional extra saved copies
/// to `example`, re-exporting its format 2 catalog.
fn add_saved_copies(pack: &mut Pack, extra_copies: &[Value]) {
    let rev1 = format!("sha256:{}", "1".repeat(64));
    let fp1 = format!("sha256:{}", "a".repeat(64));
    let mut impls = vec![json!({
        "kind": "copy",
        "name": "collection-empty",
        "linkage": "copy"
    })];
    let mut records = vec![json!({
        "format": 2,
        "pattern": "empty-collection",
        "name": "collection-empty",
        "status": "stable",
        "html": "<section class=\"empty-state\">\n\t<h2>No orders yet</h2>\n\t<p>Create your first order to get started.</p>\n</section>\n",
        "css": ".empty-state { display: grid; gap: var(--space-md); margin: 0; }\n",
        "dependencies": ["example-field"],
        "tokens": ["--space-md"],
        "themeStylesheet": "@example/theme/tokens.css",
        "setup": "empty",
        "revision": rev1,
        "fingerprint": fp1,
        "changeNote": "Initial empty state reference.",
        "origin": { "id": "orders--empty" },
        "keep": [
            { "id": "empty-collection.keep.no-outer-margin", "basis": "verified" },
            { "id": "empty-collection.keep.clear-heading", "basis": "ungated" }
        ]
    })];
    for extra in extra_copies {
        impls.push(json!({
            "kind": "copy",
            "name": extra["name"],
            "linkage": "copy"
        }));
        records.push(extra.clone());
    }
    impls.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));

    let pat = json!({
        "format": 2,
        "pattern": "empty-collection",
        "summary": "Show an empty collection state with a heading and next step.",
        "status": "stable",
        "scope": "composition",
        "facets": { "purpose": ["empty-state"] },
        "useWhen": [{ "id": "empty-collection.use.empty", "text": "Use when a list holds zero items." }],
        "avoidWhen": [{ "id": "empty-collection.avoid.loading", "text": "Avoid while data is still loading." }],
        "keep": [
            {
                "id": "empty-collection.keep.no-outer-margin",
                "text": "The empty region carries no outer margin.",
                "gate": "no-outer-margin"
            },
            {
                "id": "empty-collection.keep.clear-heading",
                "text": "Lead with a short heading explaining what is empty."
            }
        ],
        "customize": [
            {
                "id": "empty-collection.customize.copy",
                "text": "Adapt the heading and explanation text to the collection."
            }
        ],
        "setups": {
            "empty": {
                "text": "An empty collection region with heading and body.",
                "targets": { "region": { "role": "region", "name": "Orders" } }
            }
        },
        "gates": {
            "no-outer-margin": {
                "setup": "empty",
                "scenario": [
                    { "id": "check-margin", "expect": { "target": "region", "layout": { "noOuterMargin": true } } }
                ]
            }
        },
        "implementations": impls
    });

    pack.set_json("data/example/patterns/empty-collection.json", &pat);
    for copy in &records {
        let name = copy["name"].as_str().unwrap();
        pack.set_json(
            &format!("data/example/patterns/empty-collection/{name}.json"),
            copy,
        );
    }
    let existing_cat = pack.json("data/example/library.json");
    let stamp = json!({
        "title": existing_cat["title"],
        "package": existing_cat["package"],
        "prefix": existing_cat["prefix"],
    });
    let rebuilt = export_catalog(&pack.files, "example", &stamp);
    pack.files
        .insert("data/example/library.json".to_owned(), rebuilt);
}

#[tokio::test]
async fn job_08_find_outdated_copies_brief_open_and_not_found() {
    let rev1 = format!("sha256:{}", "1".repeat(64));
    let rev2 = format!("sha256:{}", "2".repeat(64));
    let rev3 = format!("sha256:{}", "3".repeat(64));
    let mut pack = Pack::example();
    add_saved_copies(&mut pack, &[]);
    let fx = pack.host();

    // Job 8 step 1: source holds only provenance markers (zero component tags): current, differs, unknown.
    let source = format!(
        "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\">…</section>\n\
         <section data-pattern-copy=\"example/empty-collection/collection-empty {rev2}\">…</section>\n\
         <section data-pattern-copy=\"example/saved-search/search-saved {rev3}\">…</section>"
    );
    let briefed = fx.brief(json!({ "source": source })).await;
    assert_eq!(briefed["success"], true, "{briefed}");
    let d = data(&briefed);
    assert_eq!(d["content"]["trust"], "content");
    assert_eq!(d["content"]["components"], json!([]));
    // Library envelope includes `example` even with zero component tags (A31.5).
    assert_eq!(d["libraries"].as_array().unwrap().len(), 1);
    assert_eq!(d["libraries"][0]["library"], "example");
    assert_eq!(d["content"]["libraries"].as_array().unwrap().len(), 1);

    let copies = d["content"]["copies"].as_array().unwrap();
    assert_eq!(copies.len(), 3);
    assert_eq!(copies[0]["library"], "example");
    assert_eq!(copies[0]["pattern"], "empty-collection");
    assert_eq!(copies[0]["implementation"], "collection-empty");
    assert_eq!(copies[0]["state"], "current");
    assert_eq!(copies[0]["line"], 1);
    assert_eq!(copies[0]["revision"], rev1);
    assert_eq!(copies[0]["status"], "stable");
    assert!(copies[0].get("currentRevision").is_none());

    assert_eq!(copies[1]["library"], "example");
    assert_eq!(copies[1]["pattern"], "empty-collection");
    assert_eq!(copies[1]["implementation"], "collection-empty");
    assert_eq!(copies[1]["state"], "differs");
    assert_eq!(copies[1]["line"], 2);
    assert_eq!(copies[1]["revision"], rev2);
    assert_eq!(copies[1]["currentRevision"], rev1);
    assert_eq!(copies[1]["status"], "stable");

    assert_eq!(copies[2]["library"], "example");
    assert_eq!(copies[2]["pattern"], "saved-search");
    assert_eq!(copies[2]["implementation"], "search-saved");
    assert_eq!(copies[2]["state"], "unknown");
    assert_eq!(copies[2]["line"], 3);
    assert_eq!(copies[2]["revision"], rev3);
    assert!(copies[2].get("currentRevision").is_none());
    assert!(copies[2].get("status").is_none());

    // Matched copies add their pattern once to `content.patterns`.
    let pats = d["content"]["patterns"].as_array().unwrap();
    assert_eq!(pats.len(), 1);
    assert_eq!(pats[0]["library"], "example");
    assert_eq!(pats[0]["pattern"], "empty-collection");
    assert_eq!(
        pats[0]["keep"][0]["id"],
        "empty-collection.keep.no-outer-margin"
    );

    // `OUTDATED_COPIES` warning carries `{ differs: 1, unknown: 1 }`.
    let warnings = briefed["warnings"].as_array().unwrap();
    let outdated = warnings
        .iter()
        .find(|w| w["code"] == "OUTDATED_COPIES")
        .expect("expected OUTDATED_COPIES warning");
    assert_eq!(outdated["details"], json!({ "differs": 1, "unknown": 1 }));
    assert!(
        outdated["message"]
            .as_str()
            .unwrap()
            .contains("components-pattern-open")
    );

    // Job 8 step 2: open current copy's markup, styles and keep statements to repair the one that differs.
    let opened = fx
        .pattern_open(json!({
            "library": "example",
            "pattern": "empty-collection",
            "implementation": "collection-empty",
            "sections": ["keep", "source"]
        }))
        .await;
    assert_eq!(opened["success"], true, "{opened}");
    let p = &data(&opened)["content"]["pattern"];
    assert_eq!(p["library"], "example");
    assert_eq!(p["pattern"], "empty-collection");
    assert_eq!(p["implementations"][0]["kind"], "copy");
    assert_eq!(p["implementations"][0]["name"], "collection-empty");
    assert_eq!(p["implementations"][0]["revision"], rev1);
    assert!(p["implementations"][0]["html"].is_string());
    assert!(p["implementations"][0]["css"].is_string());

    // Job 8 step 3: unknown pattern refused with `PATTERN_NOT_FOUND` suggesting `components-pattern-list`.
    let missing = fx.pattern_open(json!({ "pattern": "saved-search" })).await;
    assert_eq!(missing["success"], false);
    assert_eq!(code(&missing), "PATTERN_NOT_FOUND");
    assert!(
        missing["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("components-pattern-list")
    );
}

#[tokio::test]
async fn job_10_copy_and_adapt_brief_reports_current_provenance_and_pattern_guidance() {
    let mut pack = Pack::example();
    add_saved_copies(&mut pack, &[]);
    let fx = pack.host();

    // Job 10 step 1: open stamped copy from Umbel.
    let opened = fx
        .pattern_open(json!({
            "library": "example",
            "pattern": "empty-collection",
            "implementation": "collection-empty",
            "sections": ["keep", "customize", "setups", "source"]
        }))
        .await;
    assert_eq!(opened["success"], true, "{opened}");
    let stamped_html = data(&opened)["content"]["pattern"]["implementations"][0]["html"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(stamped_html.contains("data-pattern-copy="));

    // Job 10 step 4: adapt heading text in the stamped HTML and brief the page.
    let adapted = stamped_html.replace("No orders yet", "No invoices yet");
    let briefed = fx.brief(json!({ "source": adapted })).await;
    assert_eq!(briefed["success"], true, "{briefed}");
    let d = data(&briefed);
    assert_eq!(d["content"]["trust"], "content");
    let copies = d["content"]["copies"].as_array().unwrap();
    assert_eq!(copies.len(), 1);
    assert_eq!(copies[0]["state"], "current");
    assert_eq!(copies[0]["library"], "example");
    assert_eq!(copies[0]["pattern"], "empty-collection");
    assert_eq!(copies[0]["implementation"], "collection-empty");
    let pats = d["content"]["patterns"].as_array().unwrap();
    assert_eq!(pats.len(), 1);
    assert_eq!(pats[0]["pattern"], "empty-collection");
    assert_eq!(
        pats[0]["keep"][0]["id"],
        "empty-collection.keep.no-outer-margin"
    );
    // All copies are current -> no `OUTDATED_COPIES` warning.
    assert!(
        briefed["warnings"]
            .as_array()
            .is_none_or(|ws| ws.iter().all(|w| w["code"] != "OUTDATED_COPIES")),
        "unexpected OUTDATED_COPIES warning: {briefed}"
    );
}

#[tokio::test]
async fn brief_copies_comment_markers_deprecated_api_detail_text_render_and_limit_cap() {
    let rev1 = format!("sha256:{}", "1".repeat(64));
    let rev2 = format!("sha256:{}", "2".repeat(64));
    let rev_old = format!("sha256:{}", "9".repeat(64));
    let fp2 = format!("sha256:{}", "b".repeat(64));
    let deprecated_copy = json!({
        "format": 2,
        "pattern": "empty-collection",
        "name": "legacy-empty",
        "status": "deprecated",
        "replacedBy": "collection-empty",
        "html": "<h2>Empty</h2>\n<p>Old layout.</p>\n",
        "css": "",
        "dependencies": [],
        "tokens": [],
        "revision": rev2,
        "fingerprint": fp2,
        "origin": { "id": "orders--legacy" },
        "keep": [
            { "id": "empty-collection.keep.no-outer-margin", "basis": "verified" }
        ]
    });
    let mut pack = Pack::example();
    add_saved_copies(&mut pack, &[deprecated_copy]);
    let fx = pack.host();

    let source = format!(
        "<!-- pattern-copy: example/empty-collection/legacy-empty {rev_old} -->\n\
         <section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"></section>"
    );

    // 1. Deprecated copy carries `status: "deprecated"` and `replacedBy`, and comment markers work.
    let briefed = fx.brief(json!({ "source": source })).await;
    let d = data(&briefed);
    let copies = d["content"]["copies"].as_array().unwrap();
    assert_eq!(copies.len(), 2);

    // 1b. Markers inside JSX prop expressions, after JS `<ident` comparisons, and after comments
    //     with apostrophes are all extracted in source order.
    let tricky_source = format!(
        "<Card body={{<section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"/>}} />\n\
         if (a <b && c) {{ return html`<section data-pattern-copy=\"example/empty-collection/collection-empty {rev_old}\"></section>`; }}\n\
         // the <section element, don't nest\n\
         <section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"></section>"
    );
    let tricky = fx.brief(json!({ "source": tricky_source })).await;
    assert_eq!(tricky["success"], true, "{tricky}");
    assert_eq!(
        data(&tricky)["content"]["copies"].as_array().unwrap().len(),
        3,
        "expected all 3 markers extracted from JSX/JS/comment source: {tricky}"
    );
    assert_eq!(copies[0]["implementation"], "legacy-empty");
    assert_eq!(copies[0]["line"], 1);
    assert_eq!(copies[0]["state"], "differs");
    assert_eq!(copies[0]["currentRevision"], rev2);
    assert_eq!(copies[0]["status"], "deprecated");
    assert_eq!(copies[0]["replacedBy"], "collection-empty");
    assert_eq!(copies[1]["implementation"], "collection-empty");
    assert_eq!(copies[1]["line"], 2);
    assert_eq!(copies[1]["state"], "current");

    // 2. `detail: "api"` still serves `content.copies` and keeps `example` in `libraries`,
    //    while omitting `content.patterns` with a `reason: "detail"` entry.
    let api = fx.brief(json!({ "source": source, "detail": "api" })).await;
    let api_d = data(&api);
    assert_eq!(api_d["content"]["copies"].as_array().unwrap().len(), 2);
    assert!(api_d["content"].get("patterns").is_none());
    assert_eq!(api_d["libraries"][0]["library"], "example");
    assert!(api_d["omitted"].as_array().unwrap().iter().any(|o| {
        o["reason"] == "detail"
            && o["pattern"] == "example/empty-collection"
            && o["open"]["command"] == "components-pattern-open"
    }));

    // 3. `render: "text"` emits `[copies]` with quoted `> line <n>: ...` lines (A31.8).
    let text_res = fx
        .brief(json!({ "source": source, "render": "text" }))
        .await;
    let text = data(&text_res)["text"].as_str().unwrap();
    assert!(text.contains("\n[copies]\n"), "{text}");
    assert!(
        text.contains(&format!(
            "> line 1: example/empty-collection/legacy-empty differs ({rev_old} -> {rev2})\n"
        )),
        "{text}"
    );
    assert!(
        text.contains(&format!(
            "> line 2: example/empty-collection/collection-empty current ({rev1})\n"
        )),
        "{text}"
    );

    // 4. More than 128 valid markers: caps `content.copies` at 128, records `reason: "limit"` in
    //    JSON and `render: "text"`, and still counts a stale marker past index 128 in `OUTDATED_COPIES`.
    let mut many_source = format!(
        "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"></section>\n"
    )
    .repeat(132);
    many_source.push_str(&format!(
        "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev_old}\"></section>\n"
    ));
    let capped = fx
        .brief_with_budget(json!({ "source": many_source }), 96_000)
        .await;
    let capped_d = data(&capped);
    assert_eq!(capped_d["content"]["copies"].as_array().unwrap().len(), 128);
    assert!(
        capped_d["omitted"]
            .as_array()
            .unwrap()
            .contains(&json!({ "reason": "limit", "copies": 5 })),
        "expected limit omission for 5 dropped copies: {}",
        capped_d["omitted"]
    );
    assert!(
        capped["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["code"] == "OUTDATED_COPIES"
                && w["details"] == json!({ "differs": 1, "unknown": 0 })),
        "stale marker past index 128 must still fire OUTDATED_COPIES: {capped}"
    );
    let capped_text = fx
        .brief_with_budget(json!({ "source": many_source, "render": "text" }), 96_000)
        .await;
    assert!(
        data(&capped_text)["text"]
            .as_str()
            .unwrap()
            .contains("[left out over the limit: 5 copies]"),
        "{capped_text}"
    );

    // 5. 128 outdated markers with zero components at the default 40k budget fails with
    //    `OUTPUT_BUDGET_EXCEEDED` naming `copies` and suggesting `components-check`.
    let all_differs = format!(
        "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev_old}\"></section>\n"
    )
    .repeat(128);
    let over_40k = fx.brief(json!({ "source": all_differs })).await;
    assert_eq!(over_40k["success"], false, "{over_40k}");
    assert_eq!(code(&over_40k), "OUTPUT_BUDGET_EXCEEDED");
    assert_eq!(over_40k["error"]["details"]["copies"], 128);
    assert!(
        over_40k["error"]["message"]
            .as_str()
            .unwrap()
            .contains("saved copy marker"),
        "{over_40k}"
    );
    assert!(
        over_40k["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("components-check"),
        "{over_40k}"
    );
}

#[tokio::test]
async fn step_10c_sheds_copies_after_pattern_keep_before_a11y_and_skips_when_components_empty() {
    let rev1 = format!("sha256:{}", "1".repeat(64));
    let rev_old = format!("sha256:{}", "9".repeat(64));
    let mut pack = Pack::example();
    add_saved_copies(&mut pack, &[]);
    let fx = pack.host();

    // 1. With components present, Step 10c sheds `content.copies` after Step 10b (`patternKeep`)
    //    and before Step 11 (`a11y`), while preserving `OUTDATED_COPIES`.
    let mut source = String::from("<example-select></example-select>\n");
    for i in 0..8 {
        let rev = if i == 0 { &rev_old } else { &rev1 };
        source.push_str(&format!(
            "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev}\"></section>\n"
        ));
    }
    let full = fx
        .brief_with_budget(json!({ "source": source, "detail": "full" }), 96_000)
        .await;
    let mut target = result_bytes(&full).saturating_sub(1);
    let mut saw_copies_shed_before_a11y = false;
    while target >= 1_024 {
        let res = fx
            .brief(json!({
                "source": source,
                "detail": "full",
                "maxBytes": target
            }))
            .await;
        if res["success"] == false {
            break;
        }
        let bytes = result_bytes(&res);
        assert!(bytes <= target);
        let d = data(&res);
        let omitted = d["omitted"].as_array().unwrap();
        let comp_sections: Vec<&str> = omitted
            .iter()
            .find(|o| {
                o["reason"] == "budget"
                    && o.get("pattern").is_none()
                    && o["open"]["command"] == "components-open"
            })
            .and_then(|o| o["sections"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let copies_shed = omitted.iter().any(|o| {
            o["reason"] == "budget"
                && o["pieces"] == json!(["copies"])
                && o["open"]["command"] == "components-check"
        });
        let patterns_shed = d["content"].get("patterns").is_none();
        if copies_shed {
            assert!(
                patterns_shed,
                "Step 10c must not shed content.copies before Step 10b sheds content.patterns"
            );
            assert!(d["content"].get("copies").is_none());
            // Warning stays active even after `content.copies` is shed.
            assert!(
                res["warnings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|w| w["code"] == "OUTDATED_COPIES")
            );
            if !comp_sections.contains(&"a11y") {
                saw_copies_shed_before_a11y = true;
            }
        }
        target = bytes.saturating_sub(1);
    }
    assert!(
        saw_copies_shed_before_a11y,
        "expected Step 10c to shed content.copies after patternKeep and before a11y"
    );
    // Verify `render: "text"` renders the Step 10c header pointing to `components-check`.
    let text_full = fx
        .brief_with_budget(
            json!({ "source": source, "detail": "full", "render": "text" }),
            96_000,
        )
        .await;
    let mut text_target = result_bytes(&text_full).saturating_sub(1);
    let mut saw_text_10c = false;
    while text_target >= 1_024 {
        let text_res = fx
            .brief(json!({
                "source": source,
                "detail": "full",
                "render": "text",
                "maxBytes": text_target
            }))
            .await;
        if text_res["success"] == false {
            break;
        }
        let bytes = result_bytes(&text_res);
        if data(&text_res)["text"]
            .as_str()
            .unwrap()
            .contains("[left out to fit: copies; components-check returns them]")
        {
            saw_text_10c = true;
            break;
        }
        text_target = bytes.saturating_sub(1);
    }
    assert!(
        saw_text_10c,
        "expected render: \"text\" Step 10c header pointing to components-check"
    );

    // 2. When `content.components` is empty, Step 10c is skipped so `content.copies` stays even
    //    after Step 10b sheds `content.patterns`, and tightening further fails with
    //    `OUTPUT_BUDGET_EXCEEDED` instead of shedding `content.copies`.
    let copy_only_source = format!(
        "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"></section>\n"
    )
    .repeat(6);
    let copy_only_full = fx.brief(json!({ "source": copy_only_source })).await;
    let copy_only_bytes = result_bytes(&copy_only_full);
    assert!(
        copy_only_bytes > 1_800,
        "expected copy-only brief above 1800 bytes, got {copy_only_bytes}"
    );
    // Tightening past the empty `rules` array drop forces Step 10b (`patternKeep`), keeping `content.copies`.
    let tightened = fx
        .brief(json!({
            "source": copy_only_source,
            "maxBytes": copy_only_bytes - 50
        }))
        .await;
    assert_eq!(tightened["success"], true, "{tightened}");
    let td = data(&tightened);
    assert_eq!(td["content"]["components"], json!([]));
    assert!(td["content"].get("patterns").is_none());
    assert_eq!(td["content"]["copies"].as_array().unwrap().len(), 6);
    assert!(
        !td["omitted"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["pieces"] == json!(["copies"])),
        "Step 10c must be skipped when content.components is empty: {}",
        td["omitted"]
    );
    // Tightening below the copy-only floor fails with `OUTPUT_BUDGET_EXCEEDED` rather than shedding `copies`.
    let tightened_bytes = result_bytes(&tightened);
    assert!(tightened_bytes > 1_024);
    let too_tight = fx
        .brief(json!({
            "source": copy_only_source,
            "maxBytes": tightened_bytes - 1
        }))
        .await;
    assert_eq!(too_tight["success"], false, "{too_tight}");
    assert_eq!(code(&too_tight), "OUTPUT_BUDGET_EXCEEDED");
}

#[tokio::test]
async fn brief_copies_honor_approval_status_and_minimum_basis() {
    let rev1 = format!("sha256:{}", "1".repeat(64));
    let rev2 = format!("sha256:{}", "2".repeat(64));
    let fp2 = format!("sha256:{}", "b".repeat(64));
    let proposed_copy = json!({
        "format": 2,
        "pattern": "empty-collection",
        "name": "proposed-empty",
        "status": "preview",
        "approvalStatus": "proposed",
        "html": "<section><p>Draft review.</p></section>\n",
        "css": "",
        "dependencies": [],
        "tokens": [],
        "revision": rev2,
        "fingerprint": fp2,
        "origin": { "id": "orders--proposed" },
        "keep": [
            { "id": "empty-collection.keep.no-outer-margin", "basis": "verified" }
        ]
    });
    let mut pack = Pack::example();
    add_saved_copies(&mut pack, &[proposed_copy]);
    let fx = pack.host();

    let source = format!(
        "<section data-pattern-copy=\"example/empty-collection/proposed-empty {rev2}\"></section>"
    );

    // Without `includeProposed`, the proposed copy is hidden (`unknown` + OUTDATED_COPIES).
    let hidden = fx.brief(json!({ "source": source })).await;
    assert_eq!(data(&hidden)["content"]["copies"][0]["state"], "unknown");
    assert!(data(&hidden)["content"].get("patterns").is_none());
    assert!(
        hidden["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["code"] == "OUTDATED_COPIES")
    );

    // With `includeProposed: true`, the proposed copy resolves as `current` and brings its pattern.
    let visible = fx
        .brief(json!({ "source": source, "includeProposed": true }))
        .await;
    assert_eq!(data(&visible)["content"]["copies"][0]["state"], "current");
    assert_eq!(
        data(&visible)["content"]["patterns"][0]["pattern"],
        "empty-collection"
    );

    // Under `minimum_basis = "verified"`, `content.copies` stays served while authored pattern
    // statements (`ungated` keep + `customize`) are omitted.
    let mut config = toml::Table::new();
    config.insert("minimum_basis".into(), "verified".into());
    let verified_fx = pack.host_with(config);
    let verified = verified_fx
        .brief(json!({
            "source": format!(
                "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"></section>"
            )
        }))
        .await;
    let vd = data(&verified);
    assert_eq!(vd["content"]["copies"][0]["state"], "current");
    assert_eq!(
        vd["content"]["patterns"][0]["keep"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(vd["content"]["patterns"][0].get("customize").is_none());
    assert!(
        vd["omitted"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["reason"] == "minimum-basis" && o["facts"] == 2),
        "expected 2 authored pattern statements omitted under minimum_basis=verified: {}",
        vd["omitted"]
    );
}

#[tokio::test]
async fn brief_copies_follow_pattern_bindings_two_libraries_include_proposed_and_cycles() {
    let rev1 = format!("sha256:{}", "1".repeat(64));
    let mut pack = Pack::example();
    add_saved_copies(&mut pack, &[]);

    // Add second library `app` owning a `proposed` rebound `empty-collection` pattern and binding
    // `example/empty-collection -> app/empty-collection`.
    let app_pat = json!({
        "format": 2,
        "pattern": "empty-collection",
        "summary": "App-local rebound empty collection pattern.",
        "status": "stable",
        "approvalStatus": "proposed",
        "scope": "composition",
        "facets": { "purpose": ["empty-state"] },
        "useWhen": [],
        "avoidWhen": [],
        "keep": [{
            "id": "app.empty.local-rule",
            "text": "Keep app-local spacing around empty states."
        }],
        "customize": [],
        "setups": {},
        "gates": {},
        "implementations": []
    });
    pack.set_json("data/app/patterns/empty-collection.json", &app_pat);
    pack.set_json(
        "rules/app.json",
        &json!({ "format": 2, "library": "app", "rules": [] }),
    );
    pack.set_json(
        "data/app/library.json",
        &json!({
            "format": 2,
            "library": "app",
            "title": "App patterns",
            "package": { "name": "app-patterns", "version": "1.0.0" },
            "prefix": "app-",
            "digest": "",
            "rules": "",
            "components": [],
            "patterns": [{
                "pattern": "empty-collection",
                "summary": "App-local rebound empty collection pattern.",
                "status": "stable",
                "approvalStatus": "proposed",
                "scope": "composition",
                "facets": { "purpose": ["empty-state"] },
                "digest": ""
            }],
            "copies": [],
            "patternBindings": {
                "example/empty-collection": "app/empty-collection"
            }
        }),
    );
    pack.regenerate("app");
    let fx = pack.host();

    let source = format!(
        "<section data-pattern-copy=\"example/empty-collection/collection-empty {rev1}\"></section>"
    );

    // 1. While `app/empty-collection` is `proposed`, default brief falls back to `example/empty-collection`.
    let fallback = fx.brief(json!({ "source": source })).await;
    assert_eq!(fallback["success"], true, "{fallback}");
    assert_eq!(
        data(&fallback)["content"]["patterns"][0]["library"],
        "example"
    );
    assert_eq!(data(&fallback)["libraries"].as_array().unwrap().len(), 1);

    // 2. With `includeProposed: true`, the matched copy rebinds to `app/empty-collection`,
    //    putting both `app` and `example` in `libraries`, and requiring qualified `known` ids.
    let rebound = fx
        .brief(json!({
            "source": source,
            "includeProposed": true,
            "known": ["app/app.empty.local-rule"]
        }))
        .await;
    assert_eq!(rebound["success"], true, "{rebound}");
    let rd = data(&rebound);
    let lib_ids: Vec<&str> = rd["libraries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["library"].as_str().unwrap())
        .collect();
    assert_eq!(lib_ids, ["app", "example"]);
    assert_eq!(rd["content"]["patterns"][0]["library"], "app");
    assert_eq!(
        rd["content"]["patterns"][0]["keep"][0]["id"],
        "app.empty.local-rule"
    );
    assert!(
        rd["content"]["patterns"][0]["keep"][0]
            .get("text")
            .is_none()
    );

    // 3. When Step 10c sheds `content.copies` on a brief with `includeProposed: true`,
    //    `omitted[].open` propagates `includeProposed: true` to `components-check`.
    let shed_source = format!("<example-select></example-select>\n{}", source.repeat(6));
    let shed_full = fx
        .brief_with_budget(
            json!({ "source": shed_source, "detail": "full", "includeProposed": true }),
            96_000,
        )
        .await;
    let mut target = result_bytes(&shed_full).saturating_sub(1);
    let mut saw_include_proposed_open = false;
    while target >= 1_024 {
        let res = fx
            .brief(json!({
                "source": shed_source,
                "detail": "full",
                "includeProposed": true,
                "maxBytes": target
            }))
            .await;
        if res["success"] == false {
            break;
        }
        let bytes = result_bytes(&res);
        if data(&res)["omitted"].as_array().unwrap().iter().any(|o| {
            o["reason"] == "budget"
                && o["pieces"] == json!(["copies"])
                && o["open"] == json!({ "command": "components-check", "includeProposed": true })
        }) {
            saw_include_proposed_open = true;
            break;
        }
        target = bytes.saturating_sub(1);
    }
    assert!(
        saw_include_proposed_open,
        "expected Step 10c omitted.open to carry includeProposed: true"
    );

    // 4. A cycle in `patternBindings` reached from a matched copy refuses with `PATTERN_BINDING_INVALID`.
    let mut cycle_pack = pack.clone();
    cycle_pack.edit("data/app/patterns/empty-collection.json", |p| {
        p["approvalStatus"] = json!("approved");
    });
    cycle_pack.edit("data/app/library.json", |cat| {
        cat["patterns"][0]["approvalStatus"] = json!("approved");
        cat["patternBindings"] = json!({
            "example/empty-collection": "app/empty-collection",
            "app/empty-collection": "example/empty-collection"
        });
    });
    cycle_pack.regenerate("app");
    let cycle_res = cycle_pack.host().brief(json!({ "source": source })).await;
    assert_eq!(cycle_res["success"], false, "{cycle_res}");
    assert_eq!(code(&cycle_res), "PATTERN_BINDING_INVALID");
    assert_eq!(cycle_res["error"]["details"]["reason"], "cycle");
}
