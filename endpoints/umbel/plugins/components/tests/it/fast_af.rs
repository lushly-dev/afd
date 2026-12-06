//! The end-to-end test (step C4): FAST-AF's pack, built by Specimen from `violet-elements`'
//! stories and exported by `specimen pack-export`, loaded as a space override beside the example
//! library, answering briefs. With it, the proposal's criteria 1 (one round trip), 2 (smaller
//! than what it replaces) and 7 (ships empty) on the real library.
//!
//! The test exports at run time, from committed files alone: the records and rules are
//! `violet-elements`' committed pack, which the format's exported form holds byte for byte, and the
//! catalog is derived from them and the library's stamp as `pack-export` derives it
//! (`support::export_catalog`, held to Specimen's own export of its example by
//! `catalog_is_what_specimen_exports`). A rebuilt record needs no second step here, and the test
//! needs neither Node nor a Specimen build (plugin specification A27). Neither Specimen nor Umbel
//! depends on the other: this test reads files, as `default_pack.rs` reads Specimen's fixture.
use crate::support;
use serde_json::{Value, json};
use support::*;

/// The library id `violet-elements`' configuration gives its pack.
const LIBRARY: &str = "violet-elements";

/// A host serving FAST-AF's export beside the example in space `main`. The reader refusing the
/// pack means a committed record is not a valid pack record, which `specimen pack-check` names.
async fn fast_af_host() -> Fx {
    let fx = Pack::fast_af().host();
    let result = fx.list(json!({ "library": LIBRARY })).await;
    assert!(
        result["success"] == true,
        "the reader refused FAST-AF's committed pack; run `specimen pack-check` from \
         foundations/fast-af/packages/violet-elements to see which record. {result}"
    );
    fx
}

/// The catalog the tests derive is the one `specimen pack-export` writes: from Specimen's committed
/// example and the stamp its exported example carries, `export_catalog` gives that exported
/// catalog byte for byte (Specimen's tests hold the fixture to `packCatalog`).
#[test]
fn catalog_is_what_specimen_exports() {
    let committed = read_tree(&specimen_fixtures().join("committed"));
    let exported =
        std::fs::read(specimen_fixtures().join("exported/data/example/library.json")).unwrap();
    let catalog: Value = serde_json::from_slice(&exported).unwrap();
    assert!(
        catalog.get("revision").is_none(),
        "export_catalog stamps no revision"
    );
    let stamp = json!({
        "title": catalog["title"],
        "package": catalog["package"],
        "prefix": catalog["prefix"],
    });
    let derived = export_catalog(&committed, "example", &stamp);
    assert_eq!(
        String::from_utf8(derived).unwrap(),
        String::from_utf8(exported).unwrap()
    );
}

fn pages() -> Vec<(String, u64, Vec<String>)> {
    let pages: Value =
        serde_json::from_slice(&std::fs::read(fast_af_fixtures().join("pages.json")).unwrap())
            .unwrap();
    pages["pages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|page| {
            (
                page["page"].as_str().unwrap().to_owned(),
                page["declarations"].as_u64().unwrap(),
                page["tags"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|tag| tag.as_str().unwrap().to_owned())
                    .collect(),
            )
        })
        .collect()
}

fn unknown_tags(result: &Value) -> Vec<String> {
    data(result)["unknown"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["tag"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn the_export_is_served_whole_beside_the_example_library() {
    let fx = fast_af_host().await;
    let result = fx.list(json!({})).await;
    let libraries: Vec<&str> = data(&result)["libraries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|library| library["library"].as_str().unwrap())
        .collect();
    assert_eq!(libraries, ["example", LIBRARY]);
    let catalog = Pack::fast_af().json("data/violet-elements/library.json");
    let listed = fx
        .list(json!({ "library": LIBRARY, "prefix": "violet-" }))
        .await;
    let library = &data(&listed)["libraries"][0];
    assert_eq!(library["package"], catalog["package"]["name"]);
    assert_eq!(library["digest"], catalog["digest"]);
    // Every record the catalog lists is a record the committed pack holds, and the reverse.
    let committed = read_tree(&fast_af_committed().join("data/violet-elements/components"));
    assert_eq!(
        catalog["components"].as_array().unwrap().len(),
        committed.len()
    );
    assert_eq!(
        committed.len(),
        83,
        "B4's pack covers every tag of the library"
    );
}

/// Criterion 1: twenty of FAST-AF's tags in one call inside the default budget, from an override
/// that also holds the example library, with no requested tag missing from both lists.
#[tokio::test]
async fn twenty_components_are_briefed_in_one_call_inside_the_default_budget() {
    let fx = fast_af_host().await;
    let (_, _, requested) = pages()
        .into_iter()
        .find(|(page, _, _)| page == "Twenty-component page")
        .unwrap();
    assert_eq!(requested.len(), 20);
    // The time a call takes on the real pack (debug build, as the tests run), printed with no
    // threshold for the cache follow-up: the median of five calls.
    let mut times = Vec::new();
    let mut result = Value::Null;
    for _ in 0..5 {
        let started = std::time::Instant::now();
        result = fx.brief(json!({ "tags": requested })).await;
        times.push(started.elapsed().as_millis());
    }
    times.sort_unstable();
    let (used, limit) = measured(&result);
    assert_eq!(limit, 40_000, "the default budget");
    assert!(used <= limit, "{used} of {limit}");
    let answered = tags(&result);
    let unknown = unknown_tags(&result);
    for tag in &requested {
        assert!(
            answered.contains(tag) || unknown.contains(tag),
            "{tag} is in neither components nor unknown"
        );
    }
    assert_eq!(
        answered, requested,
        "every tag answered, in the order asked"
    );
    assert!(unknown.is_empty());
    eprintln!(
        "fast_af: twenty components, {used} of {limit} bytes in {} ms (median of five; {times:?}); omitted {}",
        times[2],
        data(&result)["omitted"]
    );
}

/// Criterion 2, as the owner reset it on 2026-11-13: for each page of step 0.1's set, a default
/// brief is smaller than the same components' declarations, and the API alone (`detail: "api"`) is
/// at most half of them. The default brief is measured whole, at the largest budget a call can ask
/// for (it leaves out what plugin specification A24 leaves out of every default brief), and at the
/// default budget, which can only be smaller. A page whose whole brief outgrows the largest budget
/// sheds to fit it, as any call would; only the budget may make it shed, and the sizes are printed
/// (the attribute values written out for #1147 took "every package" past 96 000). The proposal's
/// first target, a default brief at most half, does not hold on FAST-AF's real pack (step C4's
/// record in the Component Briefs status) and is printed, not asserted.
#[tokio::test]
async fn each_page_s_brief_is_smaller_than_its_declarations() {
    let fx = fast_af_host().await;
    for (page, declarations, requested) in pages() {
        let target = declarations / 2;
        let default = fx.brief(json!({ "tags": requested })).await;
        let (used, limit) = measured(&default);
        assert_eq!(tags(&default), requested, "{page}");
        assert!(used <= limit, "{page}");
        let whole = fx
            .brief_with_budget(json!({ "tags": requested }), 96_000)
            .await;
        let (whole_used, _) = measured(&whole);
        let api = fx
            .brief_with_budget(json!({ "tags": requested, "detail": "api" }), 96_000)
            .await;
        let (api_used, _) = measured(&api);
        let api_omitted = data(&api)["omitted"].as_array().unwrap();
        assert!(
            api_omitted.iter().all(|entry| {
                entry["reason"] == "detail"
                    && entry["pieces"] == json!(["patterns"])
                    && entry["open"]["command"] == "components-pattern-open"
            }),
            "{page}: the API alone shed something other than detail-omitted patterns: {api_omitted:?}"
        );
        eprintln!(
            "fast_af: {page}: {} components, declarations {declarations}, half {target}; brief {used} at the default budget (omitted {}), {whole_used} at 96 000 (omitted {}), api {api_used}",
            requested.len(),
            data(&default)["omitted"],
            data(&whole)["omitted"],
        );
        let reasons: Vec<&str> = data(&whole)["omitted"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["reason"].as_str().unwrap())
            .collect();
        assert!(
            reasons == ["detail"] || reasons == ["detail", "budget"],
            "{page}: the whole brief left something out for a reason other than its budget: {reasons:?}"
        );
        assert!(
            whole_used < declarations,
            "{page}: the whole brief, {whole_used}, is not smaller than {declarations}"
        );
        assert!(
            api_used <= target,
            "{page}: the API alone, {api_used}, is over {target}"
        );
    }
}

/// Criterion 3 comparison (Patterns D1, #2826): compares the 96 000 whole brief, the 40 000
/// default brief, `detail: "api"`, and a zero-budget-omission non-examples + examples-only split
/// (at the 96 000 cap) with the committed patterns against the same pack stripped of pattern
/// records and component `patterns` links.
#[tokio::test]
async fn unshed_brief_size_with_and_without_patterns() {
    let with_patterns = fast_af_host().await;

    let mut stripped = Pack::fast_af();
    stripped
        .files
        .retain(|path, _| !path.starts_with("data/violet-elements/patterns/"));
    let comp_paths: Vec<String> = stripped
        .files
        .keys()
        .filter(|path| path.starts_with("data/violet-elements/components/"))
        .cloned()
        .collect();
    for path in comp_paths {
        stripped.edit(&path, |value| {
            if let Some(obj) = value.as_object_mut() {
                obj.remove("patterns");
            }
        });
    }
    stripped.edit("data/violet-elements/library.json", |value| {
        if let Some(obj) = value.as_object_mut() {
            obj.insert("patterns".to_owned(), json!([]));
        }
    });
    stripped.regenerate(LIBRARY);
    let without_patterns = stripped.host();

    fn budget_omitted(res: &Value) -> Vec<String> {
        data(res)["omitted"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["reason"] == "budget")
            .map(|entry| {
                let mut parts: Vec<String> = entry["sections"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                parts.extend(
                    entry["pieces"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned),
                );
                parts.join("+")
            })
            .collect()
    }

    for (page, declarations, requested) in pages() {
        let whole_with = with_patterns
            .brief_with_budget(json!({ "tags": requested }), 96_000)
            .await;
        let whole_without = without_patterns
            .brief_with_budget(json!({ "tags": requested }), 96_000)
            .await;
        let (w_with, _) = measured(&whole_with);
        let (w_without, _) = measured(&whole_without);
        let def_with = with_patterns.brief(json!({ "tags": requested })).await;
        let def_without = without_patterns.brief(json!({ "tags": requested })).await;
        let (d_with, _) = measured(&def_with);
        let (d_without, _) = measured(&def_without);
        let (a_with, _) = measured(
            &with_patterns
                .brief_with_budget(json!({ "tags": requested, "detail": "api" }), 96_000)
                .await,
        );
        let (a_without, _) = measured(
            &without_patterns
                .brief_with_budget(json!({ "tags": requested, "detail": "api" }), 96_000)
                .await,
        );
        // Also measure the brief without `examples` (fits inside 96k with zero budget shedding
        // on every page) to give an exact apples-to-apples non-example byte delta.
        let no_ex_sections = json!([
            "attributes",
            "slots",
            "events",
            "form",
            "roles",
            "usage",
            "axe",
            "rules",
            "patterns"
        ]);
        let ne_with = with_patterns
            .brief_with_budget(
                json!({ "tags": requested, "sections": no_ex_sections }),
                96_000,
            )
            .await;
        let ne_without = without_patterns
            .brief_with_budget(
                json!({ "tags": requested, "sections": no_ex_sections }),
                96_000,
            )
            .await;
        let (ne_w, _) = measured(&ne_with);
        let (ne_wo, _) = measured(&ne_without);
        assert!(
            budget_omitted(&ne_with).is_empty(),
            "{page}: non-example brief with patterns shed: {:?}",
            budget_omitted(&ne_with)
        );
        assert!(
            budget_omitted(&ne_without).is_empty(),
            "{page}: non-example brief without patterns shed: {:?}",
            budget_omitted(&ne_without)
        );
        let (ex_w, _) = measured(
            &with_patterns
                .brief_with_budget(
                    json!({ "tags": requested, "sections": ["examples"] }),
                    96_000,
                )
                .await,
        );
        let (ex_wo, _) = measured(
            &without_patterns
                .brief_with_budget(
                    json!({ "tags": requested, "sections": ["examples"] }),
                    96_000,
                )
                .await,
        );
        eprintln!(
            "criterion3: {page} (decls {declarations}): \
             96k without={w_without} (shed {:?}) with={w_with} (shed {:?}); \
             no-examples unshed without={ne_wo} with={ne_w} (delta {:+} B); \
             examples-only without={ex_wo} with={ex_w} (delta {:+} B); \
             40k without={d_without} (shed {:?}) with={d_with} (shed {:?}); \
             api without={a_without} with={a_with} (delta {:+} B)",
            budget_omitted(&whole_without),
            budget_omitted(&whole_with),
            ne_w as i64 - ne_wo as i64,
            ex_w as i64 - ex_wo as i64,
            budget_omitted(&def_without),
            budget_omitted(&def_with),
            a_with as i64 - a_without as i64,
        );
        assert!(
            w_with < declarations,
            "{page}: 96k brief {w_with} >= {declarations}"
        );
    }
}

/// Criterion 7 with the real library: the override is space `main`'s alone; `beta` keeps the
/// example the plugin ships, and knows none of FAST-AF's tags.
#[tokio::test]
async fn the_override_is_its_space_s_alone() {
    let fx = fast_af_host().await;
    let asked = json!(["violet-button", "example-select"]);
    let own = fx.brief(json!({ "space": "main", "tags": asked })).await;
    assert_eq!(tags(&own), ["violet-button", "example-select"]);
    let other = fx.brief(json!({ "space": "beta", "tags": asked })).await;
    assert_eq!(tags(&other), ["example-select"]);
    assert_eq!(unknown_tags(&other), ["violet-button"]);
}
