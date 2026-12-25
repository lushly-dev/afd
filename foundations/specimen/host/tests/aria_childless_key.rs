//! An element with only a name is quoted as Playwright quotes it when YAML would misread it.

#[allow(dead_code)]
#[path = "../src/aria.rs"]
mod aria;

use serde_json::json;

fn button_named(name: &str) -> String {
    let tree = json!({ "nodes": [
        { "nodeId": "1", "backendDOMNodeId": 10, "ignored": false,
          "role": { "type": "role", "value": "main" }, "childIds": ["2"] },
        { "nodeId": "2", "ignored": false, "role": { "type": "role", "value": "button" },
          "name": { "value": name }, "childIds": ["3"] },
        { "nodeId": "3", "ignored": false, "role": { "type": "internalRole", "value": "StaticText" },
          "name": { "value": name } }
    ]});
    aria::snapshot(&tree, 10).expect("the root is in the tree")
}

#[test]
fn a_plain_name_is_not_quoted() {
    assert_eq!(button_named("Save"), "- main:\n  - button \"Save\"");
}

#[test]
fn a_name_yaml_would_misread_is_quoted() {
    assert_eq!(
        button_named("Plan: Garden"),
        "- main:\n  - 'button \"Plan: Garden\"'",
        "the button's line reads back as a mapping"
    );
}

#[test]
fn every_element_written_without_children_is_quoted() {
    let tree = json!({ "nodes": [
        { "nodeId": "1", "backendDOMNodeId": 10, "ignored": false,
          "role": { "type": "role", "value": "main" }, "childIds": ["2", "3", "4", "5"] },
        { "nodeId": "2", "ignored": false, "role": { "type": "role", "value": "textbox" },
          "name": { "value": "Plan: Garden" }, "value": { "value": "" } },
        { "nodeId": "3", "ignored": false, "role": { "type": "role", "value": "tab" },
          "name": { "value": "Plan: Garden" },
          "properties": [{ "name": "selected", "value": { "type": "boolean", "value": true } }] },
        { "nodeId": "4", "ignored": false, "role": { "type": "role", "value": "link" },
          "name": { "value": "Bob's issue #5" } },
        { "nodeId": "5", "ignored": false, "role": { "type": "role", "value": "textbox" },
          "name": { "value": "Email" } }
    ]});
    assert_eq!(
        aria::snapshot(&tree, 10).expect("the root is in the tree"),
        [
            "- main:",
            "  - 'textbox \"Plan: Garden\"'",
            "  - 'tab \"Plan: Garden\" [selected]'",
            "  - 'link \"Bob''s issue #5\"'",
            "  - textbox \"Email\"",
        ]
        .join("\n")
    );
}
