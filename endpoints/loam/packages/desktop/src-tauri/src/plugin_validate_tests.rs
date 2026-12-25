//! The packed-manifest check: a specialist (version 4), then a worker view and a mounted app's specialists (version 5).

mod v4 {
    use super::super::*;

    fn packed_v4_view(extra_agent: &str) -> String {
        format!(
            r#"{{
                "manifest_version": 4,
                "protocol": 1,
                "plugin": {{
                    "id": "demo",
                    "title": "Demo",
                    "version": "1.0.0",
                    "description": "Demo view app",
                    "kind": "view",
                    "domains": ["demo"]
                }},
                "commands": [
                    {{
                        "name": "demo-read",
                        "title": "Read",
                        "description": "Read demo data",
                        "mutation": false,
                        "expose": {{ "agent": true }}
                    }},
                    {{
                        "name": "demo-hidden",
                        "title": "Hidden",
                        "description": "Hidden from agents",
                        "mutation": false,
                        "expose": {{ "agent": false }}
                    }}
                ],
                "agents": [{extra_agent}]
            }}"#
        )
    }

    #[test]
    fn accepts_packed_v4_view_app_with_specialist() {
        let json = packed_v4_view(
            r#"{
                "id": "demo-auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-read.\nBe concise.",
                "tools": ["demo-read"],
                "input_schema": {
                    "type": "object",
                    "properties": { "goal": { "type": "string" } }
                },
                "budget": { "calls": 3, "rounds": 2, "seconds": 30 }
            }"#,
        );
        let summary = parse_packed_app_manifest(json.as_bytes()).expect("valid v4 view manifest");
        assert_eq!(summary.id, "demo");
        assert_eq!(summary.kind, "view");

        // Exact 16,384-byte serialized input_schema is accepted; 16,385 bytes is refused.
        let prefix = r#"{"properties":{"pad":{"description":""#;
        let suffix = r#"","type":"string"}},"type":"object"}"#;
        let exact_pad = "a".repeat(16_384 - prefix.len() - suffix.len());
        let at_limit = packed_v4_view(&format!(
            r#"{{
                "id": "demo-auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-read.",
                "tools": ["demo-read"],
                "input_schema": {prefix}{exact_pad}{suffix}
            }}"#
        ));
        assert!(parse_packed_app_manifest(at_limit.as_bytes()).is_ok());
    }

    #[test]
    fn refuses_v4_specialist_violations() {
        let unpacked = packed_v4_view(
            r#"{
                "id": "auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-read.",
                "tools": ["demo-read"],
                "input_schema": "schemas/auditor.json"
            }"#,
        );
        assert!(parse_packed_app_manifest(unpacked.as_bytes()).is_err());

        let hidden_tool = packed_v4_view(
            r#"{
                "id": "auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-hidden.",
                "tools": ["demo-hidden"]
            }"#,
        );
        assert!(parse_packed_app_manifest(hidden_tool.as_bytes()).is_err());

        let reserved_all_of = packed_v4_view(
            r#"{
                "id": "auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-read.",
                "tools": ["demo-read"],
                "input_schema": {
                    "type": "object",
                    "allOf": [{ "properties": { "sessionId": { "type": "string" } } }]
                }
            }"#,
        );
        assert!(parse_packed_app_manifest(reserved_all_of.as_bytes()).is_err());

        let reserved_escaped_ref = packed_v4_view(
            r##"{
                "id": "auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-read.",
                "tools": ["demo-read"],
                "input_schema": {
                    "type": "object",
                    "$defs": {
                        "a/b~c": { "properties": { "sessionId": { "type": "string" } } }
                    },
                    "allOf": [{ "$ref": "#/$defs/a~1b~0c" }]
                }
            }"##,
        );
        assert!(parse_packed_app_manifest(reserved_escaped_ref.as_bytes()).is_err());

        let prefix = r#"{"properties":{"pad":{"description":""#;
        let suffix = r#"","type":"string"}},"type":"object"}"#;
        let over_pad = "a".repeat(16_385 - prefix.len() - suffix.len());
        let over_limit = packed_v4_view(&format!(
            r#"{{
                "id": "auditor",
                "title": "Auditor",
                "description": "Checks demo items",
                "instructions": "Use demo-read.",
                "tools": ["demo-read"],
                "input_schema": {prefix}{over_pad}{suffix}
            }}"#
        ));
        assert!(parse_packed_app_manifest(over_limit.as_bytes()).is_err());
    }
}

/// P7-A4 (phase 7, step 6): the desktop's packed-manifest check admits manifest version 5 and its `[view] runtime`,
/// as `app-manifest.v5.json` does.
mod v5 {
    use super::super::*;

    fn packed_view(version: i64, view: &str, resource: &str) -> String {
        format!(
            r#"{{
                "manifest_version": {version},
                "protocol": 1,
                "plugin": {{
                    "id": "groceries",
                    "title": "Groceries",
                    "version": "0.1.0",
                    "description": "A shopping list.",
                    "kind": "view",
                    "domains": ["groceries"]
                }},
                "view": {view},
                "ui": {{
                    "resources": [{{ "uri": "ui://groceries/main", "path": "{resource}", "title": "Groceries" }}],
                    "surfaces": {{ "main": {{ "resource": "ui://groceries/main" }} }}
                }},
                "grants": [{{ "name": "calls", "reason": "Asks another app." }}],
                "calls": [{{ "app": "umbel", "commands": ["umbel-search"] }}]
            }}"#
        )
    }

    fn packed_mounted(version: i64, mount: &str, tools: &str, budget: &str) -> String {
        format!(
            r#"{{
                "manifest_version": {version},
                "protocol": 1,
                "plugin": {{
                    "id": "pictures",
                    "title": "Pictures",
                    "version": "0.1.0",
                    "description": "Makes and edits pictures.",
                    "kind": "mounted",
                    "domains": ["pictures"]
                }},
                "mount": {{ "prefix": "pictures", "transport": "http"{mount} }},
                "agents": [{{
                    "id": "retoucher",
                    "title": "Retoucher",
                    "description": "Finishes a picture",
                    "instructions": "Read the picture, then change it.",
                    "tools": [{tools}],
                    "budget": {{ {budget} }}
                }}]
            }}"#
        )
    }

    #[test]
    fn a_mounted_tool_says_what_it_sends_and_acts_on_from_version_5() {
        fn parse(version: i64, said: &str) -> Result<String, &'static str> {
            let mount = format!(r#", "tools": [{{ "tool": "picture-crop"{said} }}]"#);
            let json = packed_mounted(version, &mount, r#""picture-crop""#, "");
            // A specialist needs version 5 as well, so an earlier manifest here has none.
            let json = if version < 5 {
                format!(
                    "{}}}",
                    json[..json.find(r#""agents""#).unwrap()]
                        .trim_end()
                        .trim_end_matches(',')
                )
            } else {
                json
            };
            parse_packed_app_manifest(json.as_bytes()).map(|summary| summary.kind)
        }
        let valid = Ok("mounted".to_owned());
        let longest = format!(r#", "acts_on": "{}""#, "p".repeat(128));
        for said in [
            "",
            r#", "sends": false"#,
            r#", "acts_on": "picture""#,
            &longest,
        ] {
            assert_eq!(parse(5, said), valid, "{said}");
        }
        assert_eq!(parse(4, ""), valid);
        for said in [r#", "sends": true"#, r#", "acts_on": "picture""#] {
            assert_eq!(
                parse(4, said),
                Err("mount.tools[].sends and acts_on require manifest_version = 5"),
                "{said}"
            );
        }
        let too_long = format!(r#", "acts_on": "{}""#, "p".repeat(129));
        for said in [r#", "acts_on": """#, r#", "acts_on": 7"#, &too_long] {
            assert_eq!(
                parse(5, said),
                Err("invalid mount.tools[].acts_on"),
                "{said}"
            );
        }
        assert_eq!(
            parse(5, r#", "sends": "no""#),
            Err("invalid mount.tools[].sends")
        );
    }

    #[test]
    fn a_mounted_app_declares_specialists_from_version_5_with_the_tools_it_lists() {
        const LISTED: &str =
            r#", "tools": [{ "tool": "picture-crop" }, { "tool": "picture-list" }]"#;
        const NARROWED: &str =
            r#", "only": ["picture-list"], "tools": [{ "tool": "picture-crop" }]"#;
        fn parse(v: i64, mount: &str, tools: &str, budget: &str) -> Result<String, &'static str> {
            let json = packed_mounted(v, mount, tools, budget);
            parse_packed_app_manifest(json.as_bytes()).map(|summary| summary.kind)
        }
        for (mount, tools) in [
            (LISTED, r#""picture-list", "picture-crop""#),
            (NARROWED, r#""picture-list""#),
        ] {
            assert_eq!(parse(5, mount, tools, ""), Ok("mounted".to_owned()));
        }
        for (mount, tool) in [
            (LISTED, r#""picture-delete""#),
            (NARROWED, r#""picture-crop""#),
            (LISTED, r#""pictures-picture-list""#),
            ("", r#""picture-list""#),
        ] {
            assert_eq!(
                parse(5, mount, tool, ""),
                Err("agents[].tools names an undeclared or non-agent command"),
                "{tool}"
            );
        }
        // A name as long as one may be, and one character longer.
        for (length, expected) in [
            (128, Ok("mounted".to_owned())),
            (129, Err("invalid agents[].tools entry")),
        ] {
            let tool = format!(r#""{}""#, "p".repeat(length));
            let only = format!(r#", "only": [{tool}]"#);
            assert_eq!(parse(5, &only, &tool, ""), expected, "{length}");
        }
        assert_eq!(
            parse(4, LISTED, r#""picture-list""#, ""),
            Err("agents on a mounted app requires manifest_version = 5")
        );
        for (key, most) in [
            ("calls", 200),
            ("rounds", 50),
            ("inputTokens", 4_000_000),
            ("outputTokens", 131_072),
            ("seconds", 1_800),
        ] {
            let budget = |value: i64| format!(r#""{key}": {value}"#);
            assert!(
                parse(5, LISTED, r#""picture-list""#, &budget(most)).is_ok(),
                "{key}"
            );
            assert_eq!(
                parse(5, LISTED, r#""picture-list""#, &budget(most + 1)),
                Err("agents[].budget value out of bounds"),
                "{key}"
            );
        }
    }

    #[test]
    fn p7_a4_admits_a_packed_version_5_worker_app_with_js_bundles() {
        let json = packed_view(
            5,
            r#"{ "runtime": "worker", "handlers": "dist/handlers.js" }"#,
            "dist/view.js",
        );
        let summary = parse_packed_app_manifest(json.as_bytes()).expect("a valid worker app");
        assert_eq!(summary.kind, "view");
        assert_eq!(summary.grants, vec!["calls".to_owned()]);
        assert_eq!(
            summary.built_paths,
            vec!["dist/handlers.js".to_owned(), "dist/view.js".to_owned()]
        );
    }

    #[test]
    fn p7_a4_admits_a_packed_version_5_frame_app_with_html_pages() {
        for view in [
            r#"{ "runtime": "frame", "handlers": "dist/handlers.html" }"#,
            r#"{ "handlers": "dist/handlers.html" }"#,
        ] {
            let json = packed_view(5, view, "dist/view.html");
            assert!(parse_packed_app_manifest(json.as_bytes()).is_ok(), "{view}");
        }
    }

    #[test]
    fn p7_a4_refuses_a_worker_app_whose_entries_are_html_and_a_frame_app_whose_entries_are_js() {
        let cases = [
            (
                r#"{ "runtime": "worker", "handlers": "dist/handlers.html" }"#,
                "dist/view.js",
                "invalid view.handlers",
            ),
            (
                r#"{ "runtime": "worker", "handlers": "dist/handlers.js" }"#,
                "dist/view.html",
                "invalid ui.resources[].path",
            ),
            (
                r#"{ "runtime": "frame", "handlers": "dist/handlers.js" }"#,
                "dist/view.html",
                "invalid view.handlers",
            ),
            (
                r#"{ "handlers": "dist/handlers.html" }"#,
                "dist/view.js",
                "invalid ui.resources[].path",
            ),
        ];
        for (view, resource, why) in cases {
            let json = packed_view(5, view, resource);
            assert_eq!(
                parse_packed_app_manifest(json.as_bytes()).err(),
                Some(why),
                "{view} {resource}"
            );
        }
    }

    #[test]
    fn p7_a4_refuses_a_runtime_other_than_frame_or_worker_and_any_runtime_under_versions_1_to_4() {
        for runtime in [r#""iframe""#, r#""""#, "true", r#"["worker"]"#] {
            let json = packed_view(
                5,
                &format!(r#"{{ "runtime": {runtime}, "handlers": "dist/handlers.js" }}"#),
                "dist/view.js",
            );
            assert_eq!(
                parse_packed_app_manifest(json.as_bytes()).err(),
                Some("invalid view.runtime"),
                "{runtime}"
            );
        }
        for version in 1..=4 {
            for runtime in ["worker", "frame"] {
                let json = packed_view(
                    version,
                    &format!(r#"{{ "runtime": "{runtime}", "handlers": "dist/handlers.html" }}"#),
                    "dist/view.html",
                );
                assert_eq!(
                    parse_packed_app_manifest(json.as_bytes()).err(),
                    Some("view.runtime requires manifest_version = 5"),
                    "{version} {runtime}"
                );
            }
        }
        // A version 4 frame app with no runtime is read as before.
        let json = packed_view(
            4,
            r#"{ "handlers": "dist/handlers.html" }"#,
            "dist/view.html",
        );
        assert!(parse_packed_app_manifest(json.as_bytes()).is_ok());
        // Version 6 is still refused.
        let json = packed_view(
            6,
            r#"{ "handlers": "dist/handlers.html" }"#,
            "dist/view.html",
        );
        assert_eq!(
            parse_packed_app_manifest(json.as_bytes()).err(),
            Some("unsupported manifest_version")
        );
    }
}
