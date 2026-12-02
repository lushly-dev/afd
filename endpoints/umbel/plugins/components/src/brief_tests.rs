use super::*;
use crate::fit::size;
use crate::pack::schema_pattern::PatternRecord;

fn make_pattern(name: &str, customize: &[(&str, &str)]) -> PatternRecord {
    let custom_items: Vec<Value> = customize
        .iter()
        .map(|(id, text)| json!({ "id": id, "text": text }))
        .collect();
    serde_json::from_value(json!({
        "pattern": name,
        "status": "stable",
        "scope": "control",
        "facets": {},
        "useWhen": [],
        "avoidWhen": [],
        "keep": [{ "id": format!("pattern.{name}.keep"), "text": "Keep invariant." }],
        "customize": custom_items,
        "setups": {},
        "gates": {},
        "implementations": []
    }))
    .unwrap()
}

fn make_library(patterns: Vec<PatternRecord>) -> Library {
    Library {
        id: "example".to_owned(),
        format: 2,
        catalog: serde_json::from_value(json!({
            "library": "example",
            "title": "Example",
            "package": { "name": "example", "version": "1.0.0" },
            "prefix": "example-",
            "digest": "sha256:0",
            "rules": "sha256:0",
            "components": []
        }))
        .unwrap(),
        rules: serde_json::from_value(json!({ "library": "example", "rules": [] })).unwrap(),
        records: Vec::new(),
        patterns,
        copies: Vec::new(),
    }
}

fn make_brief<'a>(
    libraries: &'a [Library],
    patterns: &[&str],
    known: &[&str],
    text: bool,
) -> Brief<'a> {
    Brief {
        libraries,
        asked: Vec::new(),
        names: SECTIONS.to_vec(),
        rule_text: true,
        attribute_rules: true,
        by_default: false,
        by_api: false,
        serves_authored: true,
        known: known.iter().map(|s| (*s).to_owned()).collect(),
        versions: Map::new(),
        text,
        consumer: None,
        guidance: Guidance::default(),
        resolved_explicit: patterns.iter().map(|p| (0, (*p).to_owned())).collect(),
        unknown_patterns: Vec::new(),
        copies: Vec::new(),
        dropped_copies: 0,
        outdated_copies: (0, 0),
        copy_patterns: Vec::new(),
        include_proposed: false,
    }
}

#[test]
fn step_5b_never_increases_serialized_bytes_and_shrinks_long_customize() {
    let step_5a = ORDER
        .iter()
        .position(|s| *s == Step::PatternCustomize)
        .unwrap();
    let step_5b = step_5a + 1;

    let short_libs = [make_library(vec![make_pattern(
        "short",
        &[("p.short.a", "Short customize note.")],
    )])];
    let long_libs = [make_library(vec![make_pattern(
        "long",
        &[
            (
                "p.long.a",
                "Order options by the user's most likely choice so common choices appear first.",
            ),
            (
                "p.long.b",
                "Size the trigger to the longest expected label without forcing truncation.",
            ),
            (
                "p.long.c",
                "Provide a neutral prompt when no option is preselected so a choice is clear.",
            ),
            (
                "p.long.d",
                "Keep custom group headings concise so keyboard scanning stays fast.",
            ),
        ],
    )])];
    let mixed_libs = [make_library(vec![
        short_libs[0].patterns[0].clone(),
        long_libs[0].patterns[0].clone(),
    ])];

    for text in [false, true] {
        // Short customize: Step 5b leaves bytes unchanged (never grows).
        let short = make_brief(&short_libs, &["short"], &[], text);
        let effects = short.effects(0);
        assert!(effects[step_5a].is_empty(), "text={text}");
        let before = size(&short.build(step_5a, 0, &effects));
        let after = size(&short.build(step_5b, 0, &effects));
        assert_eq!(after, before, "text={text}: short customize must not grow");

        // Long customize: Step 5b strictly reduces serialized bytes.
        let long = make_brief(&long_libs, &["long"], &[], text);
        let effects = long.effects(0);
        assert_eq!(effects[step_5a].patterns.len(), 1, "text={text}");
        let before = size(&long.build(step_5a, 0, &effects));
        let after = size(&long.build(step_5b, 0, &effects));
        assert!(
            after < before,
            "text={text}: long customize must shrink ({after} >= {before})"
        );

        // Mixed: sheds only `long` and strictly reduces serialized bytes.
        let mixed = make_brief(&mixed_libs, &["short", "long"], &[], text);
        let effects = mixed.effects(0);
        assert_eq!(effects[step_5a].patterns.len(), 1, "text={text}");
        assert_eq!(effects[step_5a].patterns[0].pattern, "long");
        let before = size(&mixed.build(step_5a, 0, &effects));
        let after = size(&mixed.build(step_5b, 0, &effects));
        assert!(
            after < before,
            "text={text}: mixed brief must shrink ({after} >= {before})"
        );

        // `known` shrinks long customize below break-even: Step 5b leaves bytes unchanged.
        let known = make_brief(
            &long_libs,
            &["long"],
            &["p.long.a", "p.long.b", "p.long.c", "p.long.d"],
            text,
        );
        let effects = known.effects(0);
        assert!(effects[step_5a].is_empty(), "text={text}");
        let before = size(&known.build(step_5a, 0, &effects));
        let after = size(&known.build(step_5b, 0, &effects));
        assert_eq!(after, before, "text={text}: known customize must not grow");
    }
}
