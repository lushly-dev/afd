use super::{
    AxState, NameMatch, TargetError, ax_state_from_tree, check_target_match, describe_target,
    filter_ax_nodes, filter_full_ax_nodes, retry_not_found, target_cdp_roles, theme_media,
};
use serde_json::json;
use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

#[test]
fn high_contrast_is_the_light_scheme_with_more_contrast() {
    assert_eq!(theme_media("light"), ("light", "no-preference"));
    assert_eq!(theme_media("dark"), ("dark", "no-preference"));
    assert_eq!(theme_media("high-contrast"), ("light", "more"));
}

#[test]
fn ax_state_reads_normalized_role_and_readonly_property() {
    let readonly_textbox = json!({
        "nodes": [{
            "role": { "type": "role", "value": "textbox" },
            "properties": [
                { "name": "readonly", "value": { "type": "boolean", "value": true } }
            ]
        }]
    });
    assert_eq!(
        ax_state_from_tree(&readonly_textbox),
        AxState {
            role: "textbox".into(),
            readonly: true,
        }
    );

    let img = json!({
        "nodes": [{
            "role": { "type": "role", "value": "image" }
        }]
    });
    assert_eq!(
        ax_state_from_tree(&img),
        AxState {
            role: "img".into(),
            readonly: false,
        }
    );

    assert_eq!(ax_state_from_tree(&json!({})), AxState::default());
}

#[test]
fn selector_target_match_distinguishes_zero_one_and_many() {
    let target = json!({ "selector": "button.primary" });

    let zero = check_target_match("save", &target, 0, None).unwrap_err();
    assert_eq!(zero.code(), "TARGET_NOT_FOUND");
    assert!(zero.to_string().contains("save"));
    assert!(zero.to_string().contains("button.primary"));
    assert!(zero.suggestion().contains("review page"));
    assert!(zero.suggestion().contains("role"));
    assert_eq!(zero.details(), json!({ "count": 0, "target": "save" }));

    let resolved = check_target_match("save", &target, 1, Some("obj-1".into())).unwrap();
    assert_eq!(resolved, "obj-1");

    let disappeared = check_target_match("save", &target, 1, None).unwrap_err();
    assert_eq!(disappeared.code(), "TARGET_NOT_FOUND");

    let many = check_target_match("save", &target, 3, Some("obj-1".into())).unwrap_err();
    assert_eq!(many.code(), "TARGET_AMBIGUOUS");
    assert!(many.to_string().contains("3"));
    assert!(many.suggestion().contains("3"));
    assert!(many.suggestion().contains("name"));
    assert!(many.suggestion().contains("review page"));
    assert_eq!(many.details(), json!({ "count": 3, "target": "save" }));
}

#[test]
fn role_target_match_distinguishes_zero_one_and_many() {
    let root = 10;
    let ax_nodes = vec![
        json!({ "backendDOMNodeId": root, "ignored": false, "name": { "value": "Root" } }),
        json!({ "backendDOMNodeId": 11, "ignored": true, "name": { "value": "Hidden" } }),
        json!({ "backendDOMNodeId": 12, "ignored": false, "name": { "value": "  Share\u{200b}  " } }),
        json!({ "backendDOMNodeId": 13, "ignored": false, "name": { "value": "Export" } }),
    ];

    // Zero matches for { role, name }
    let print_target = json!({ "role": "button", "name": "Print" });
    let print_matcher = NameMatch::from_target(&print_target);
    let print_nodes = filter_ax_nodes(Some(&ax_nodes), root, &print_matcher);
    assert_eq!(print_nodes.len(), 0);
    let not_found =
        check_target_match("print", &print_target, print_nodes.len() as u64, None).unwrap_err();
    assert_eq!(not_found.code(), "TARGET_NOT_FOUND");
    assert!(
        not_found
            .to_string()
            .contains("role \"button\", name \"Print\"")
    );
    assert!(not_found.suggestion().contains("review page"));
    assert_eq!(
        not_found.details(),
        json!({ "count": 0, "target": "print" })
    );

    // One match for { role, name } with whitespace/zero-width normalization
    let share_target = json!({ "role": "button", "name": "Share" });
    let share_matcher = NameMatch::from_target(&share_target);
    let share_nodes = filter_ax_nodes(Some(&ax_nodes), root, &share_matcher);
    assert_eq!(share_nodes.len(), 1);
    let one = check_target_match(
        "share",
        &share_target,
        share_nodes.len() as u64,
        Some("obj-share".into()),
    )
    .unwrap();
    assert_eq!(one, "obj-share");

    // Multiple matches for { role } without name
    let role_only = json!({ "role": "button" });
    let all_buttons = filter_ax_nodes(Some(&ax_nodes), root, &NameMatch::Any);
    assert_eq!(all_buttons.len(), 2);
    let ambiguous =
        check_target_match("action", &role_only, all_buttons.len() as u64, None).unwrap_err();
    assert_eq!(
        ambiguous,
        TargetError::Ambiguous {
            name: "action".into(),
            target: "role \"button\"".into(),
            count: 2,
        }
    );
    assert_eq!(ambiguous.code(), "TARGET_AMBIGUOUS");
    assert!(ambiguous.to_string().contains("2 elements"));
    assert!(ambiguous.suggestion().contains("2"));
    assert!(ambiguous.suggestion().contains("name"));
    assert!(ambiguous.suggestion().contains("review page"));
    assert_eq!(
        ambiguous.details(),
        json!({ "count": 2, "target": "action" })
    );
}

#[test]
fn anonymous_target_omits_target_field_from_details() {
    let target = json!({ "role": "button" });
    let err = check_target_match("", &target, 2, None).unwrap_err();
    assert_eq!(
        err.to_string(),
        "Target (role \"button\") matched 2 elements; expected 1"
    );
    assert_eq!(err.details(), json!({ "count": 2 }));
}

#[test]
fn role_target_ignores_virtual_ax_nodes_without_backend_dom_node_id() {
    let root = 10;
    let virtual_only = vec![json!({
        "ignored": false,
        "name": { "value": "Share" }
    })];
    let target = json!({ "role": "button", "name": "Share" });
    let matcher = NameMatch::from_target(&target);

    let none = filter_ax_nodes(Some(&virtual_only), root, &matcher);
    assert_eq!(none.len(), 0);
    let not_found = check_target_match("share", &target, none.len() as u64, None).unwrap_err();
    assert_eq!(not_found.code(), "TARGET_NOT_FOUND");

    let mixed = vec![
        json!({ "ignored": false, "name": { "value": "Share" } }),
        json!({ "backendDOMNodeId": 12, "ignored": false, "name": { "value": "Share" } }),
    ];
    let matched = filter_ax_nodes(Some(&mixed), root, &matcher);
    assert_eq!(matched.len(), 1);
    let resolved = check_target_match(
        "share",
        &target,
        matched.len() as u64,
        Some("obj-share".into()),
    )
    .unwrap();
    assert_eq!(resolved, "obj-share");
}

#[test]
fn supports_role_sets_and_prefix_or_substring_name_matchers() {
    let root = 1;
    let target = json!({ "role": ["combobox", "button", "img"], "nameStartsWith": "Fruit" });
    assert_eq!(
        target_cdp_roles(&target),
        vec!["combobox", "button", "image"]
    );
    assert_eq!(
        describe_target(&target),
        "role [\"combobox\", \"button\", \"img\"], nameStartsWith \"Fruit\""
    );

    let nodes = vec![
        json!({ "backendDOMNodeId": 2, "ignored": false, "name": { "value": "Fruit Direct seed" } }),
        json!({ "backendDOMNodeId": 3, "ignored": false, "name": { "value": "fruit lowercase" } }),
        json!({ "backendDOMNodeId": 4, "ignored": false, "name": { "value": "Choose Fruit" } }),
    ];
    let starts = filter_ax_nodes(Some(&nodes), root, &NameMatch::from_target(&target));
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["backendDOMNodeId"], json!(2));

    let contains_target = json!({ "role": ["textbox", "searchbox"], "nameContains": "Fruit" });
    assert_eq!(
        describe_target(&contains_target),
        "role [\"textbox\", \"searchbox\"], nameContains \"Fruit\""
    );
    let contains = filter_ax_nodes(
        Some(&nodes),
        root,
        &NameMatch::from_target(&contains_target),
    );
    assert_eq!(contains.len(), 2);

    let allowed = HashSet::from([1, 20, 21]);
    let full = vec![
        json!({ "backendDOMNodeId": 1, "ignored": false, "role": { "value": "dialog" }, "name": { "value": "Confirm" } }),
        json!({ "backendDOMNodeId": 20, "ignored": false, "role": { "value": "dialog" }, "name": { "value": "Confirm" } }),
        json!({ "backendDOMNodeId": 21, "ignored": false, "role": { "value": "button" }, "name": { "value": "Confirm" } }),
        json!({ "backendDOMNodeId": 99, "ignored": false, "role": { "value": "dialog" }, "name": { "value": "Confirm" } }),
    ];
    let dlg_target = json!({ "role": "dialog", "name": "Confirm" });
    let matched = filter_full_ax_nodes(
        Some(&full),
        root,
        &allowed,
        &target_cdp_roles(&dlg_target),
        &NameMatch::from_target(&dlg_target),
    );
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0]["backendDOMNodeId"], json!(20));
}

#[tokio::test]
async fn retry_not_found_retries_not_found_and_fails_fast_on_ambiguous_or_deadline() {
    let attempts = AtomicUsize::new(0);
    let found = retry_not_found(Instant::now() + Duration::from_millis(200), || {
        let n = attempts.fetch_add(1, Ordering::SeqCst);
        async move {
            if n < 2 {
                Err(TargetError::NotFound {
                    name: "dialog".into(),
                    target: "role \"dialog\"".into(),
                }
                .into())
            } else {
                Ok("obj-dialog".into())
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(found, "obj-dialog");
    assert_eq!(attempts.load(Ordering::SeqCst), 3);

    // Ambiguous fails immediately without waiting for the deadline.
    let amb_attempts = AtomicUsize::new(0);
    let amb_err = retry_not_found(Instant::now() + Duration::from_secs(5), || {
        amb_attempts.fetch_add(1, Ordering::SeqCst);
        async {
            Err(TargetError::Ambiguous {
                name: "action".into(),
                target: "role \"button\"".into(),
                count: 2,
            }
            .into())
        }
    })
    .await
    .unwrap_err();
    assert_eq!(amb_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(
        amb_err.downcast_ref::<TargetError>().map(TargetError::code),
        Some("TARGET_AMBIGUOUS")
    );

    // Expired deadline stops retrying and returns TARGET_NOT_FOUND.
    let expired_err = retry_not_found(Instant::now(), || async {
        Err(TargetError::NotFound {
            name: "missing".into(),
            target: "role \"dialog\"".into(),
        }
        .into())
    })
    .await
    .unwrap_err();
    assert_eq!(
        expired_err
            .downcast_ref::<TargetError>()
            .map(TargetError::code),
        Some("TARGET_NOT_FOUND")
    );
}
