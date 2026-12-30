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

    /// The cases `version-five.test.ts` answers too, and why each refused one is.
    #[test]
    fn a_tool_for_people_only_is_read_as_the_manifest_package_reads_it() {
        const CASES: &str = include_str!("../../../manifest/test/fixtures/people-only-cases.json");
        let shared: serde_json::Value = serde_json::from_str(CASES).unwrap();
        let cases = shared["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let mut manifest: serde_json::Value =
                serde_json::from_str(&packed_mounted(5, "", r#""picture-crop""#, "")).unwrap();
            manifest["manifest_version"] = case["version"].clone();
            manifest["mount"]["tools"] = case["tools"].clone();
            if let Some(only) = case.get("only") {
                manifest["mount"]["only"] = only.clone();
            }
            if case["specialist"].is_null() {
                manifest.as_object_mut().unwrap().remove("agents");
            } else {
                manifest["agents"][0]["tools"] = serde_json::json!([case["specialist"]]);
            }
            let read = parse_packed_app_manifest(manifest.to_string().as_bytes());
            let expected = if case["admitted"] == true {
                None
            } else if case["version"] == 4 {
                Some("mount.tools[].people_only requires manifest_version = 5")
            } else if name.starts_with("one that only leaves out") {
                Some("mount.tools[].people_only names a tool mount.only leaves out")
            } else if case["specialist"].is_null() {
                Some("invalid mount.tools[].people_only")
            } else {
                Some("agents[].tools names a tool only a person may run")
            };
            assert_eq!(read.map(|summary| summary.kind).err(), expected, "{name}");
        }
    }

    /// The cases `version-five.test.ts` answers too (#6509).
    #[test]
    fn the_keys_an_app_asks_for_are_read_as_the_manifest_package_reads_them() {
        const CASES: &str = include_str!("../../../manifest/test/fixtures/model-key-cases.json");
        let shared: serde_json::Value = serde_json::from_str(CASES).unwrap();
        let cases = shared["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let mut manifest: serde_json::Value =
                serde_json::from_str(&packed_mounted(5, "", r#""picture-crop""#, "")).unwrap();
            manifest["manifest_version"] = case["version"].clone();
            manifest["mount"]["keys"] = case["keys"].clone();
            manifest.as_object_mut().unwrap().remove("agents");
            let read = parse_packed_app_manifest(manifest.to_string().as_bytes());
            assert_eq!(
                read.is_ok(),
                case["admitted"] == true,
                "{name}: {:?}",
                read.err()
            );
        }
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
        // Version 6 is accepted; version 7 is refused.
        let json = packed_view(
            6,
            r#"{ "handlers": "dist/handlers.html" }"#,
            "dist/view.html",
        );
        assert!(parse_packed_app_manifest(json.as_bytes()).is_ok());
        let json = packed_view(
            7,
            r#"{ "handlers": "dist/handlers.html" }"#,
            "dist/view.html",
        );
        assert_eq!(
            parse_packed_app_manifest(json.as_bytes()).err(),
            Some("unsupported manifest_version")
        );
    }

    #[test]
    fn v6_menus_and_reserved_menu_id_validation() {
        assert!(is_reserved_plugin_name("menu"));

        let base_doc_app = |version: u8, menus_json: &str| {
            format!(
                r#"{{
                    "manifest_version": {version},
                    "protocol": 1,
                    "plugin": {{
                        "id": "jots",
                        "title": "Jots",
                        "version": "1.0.0",
                        "description": "Jots app",
                        "kind": "view",
                        "domains": ["jots"]
                    }},
                    "view": {{ "handlers": "dist/handlers.html" }},
                    "app": {{ "scope_levels": ["project"] }},
                    "grants": [],
                    "commands": [
                        {{
                            "name": "jots-reset",
                            "title": "Reset jot",
                            "description": "Reset a jot.",
                            "effects": ["store-write"],
                            "input_schema": {{ "type": "object", "properties": {{ "document": {{ "type": "string" }} }}, "required": ["document"] }}
                        }}
                    ],
                    "ui": {{
                        "documents": [
                            {{
                                "id": "jot",
                                "title": "Jot",
                                "icon": "system/document",
                                "content_schema": {{ "type": "object" }},
                                "content_version": 1,
                                "editor": {{ "entry": "dist/view.html" }},
                                "binding": {{ "model": "command", "selection": "none", "locator": "none", "conflict": "last-writer-wins" }},
                                "templates": [{{ "id": "blank", "title": "Blank", "content": {{}} }}],
                                "instance_commands": ["jots-reset"]
                            }}
                        ],
                        "menus": {menus_json}
                    }}
                }}"#
            )
        };

        // Valid v6 menu entry passes.
        let valid = base_doc_app(
            6,
            r#"[{ "place": "document", "command": "jots-reset", "label": "Reset jot", "when": "project" }]"#,
        );
        assert!(parse_packed_app_manifest(valid.as_bytes()).is_ok());

        // Refused under manifest_version 5.
        let v5 = base_doc_app(5, r#"[{ "place": "document", "command": "jots-reset" }]"#);
        assert_eq!(
            parse_packed_app_manifest(v5.as_bytes()).err(),
            Some("ui.menus requires manifest_version = 6")
        );

        // Refused on mounted apps.
        let mounted = r#"{
            "manifest_version": 6,
            "protocol": 1,
            "plugin": { "id": "m1", "title": "M1", "version": "1.0.0", "description": "M", "kind": "mounted", "domains": ["m1"] },
            "mount": { "prefix": "m1", "transport": "stdio" },
            "app": { "scope_levels": ["project"] },
            "grants": [],
            "commands": [],
            "ui": { "menus": [{ "place": "document", "command": "m1-a" }] }
        }"#;
        assert_eq!(
            parse_packed_app_manifest(mounted.as_bytes()).err(),
            Some("mounted app forbids ui.menus")
        );

        // Refused on non-array, bad place, bad when, undeclared command, reserved shell name.
        assert_eq!(
            parse_packed_app_manifest(base_doc_app(6, "{}").as_bytes()).err(),
            Some("ui.menus must be an array")
        );
        assert_eq!(
            parse_packed_app_manifest(
                base_doc_app(6, r#"[{ "place": "sidebar", "command": "jots-reset" }]"#).as_bytes()
            )
            .err(),
            Some("invalid ui.menus[].place")
        );
        assert_eq!(
            parse_packed_app_manifest(
                base_doc_app(
                    6,
                    r#"[{ "place": "document", "command": "jots-reset", "when": "editor" }]"#
                )
                .as_bytes()
            )
            .err(),
            Some("invalid ui.menus[].when")
        );
        assert_eq!(
            parse_packed_app_manifest(
                base_doc_app(6, r#"[{ "place": "document", "command": "jots-missing" }]"#)
                    .as_bytes()
            )
            .err(),
            Some("ui.menus[].command is not declared")
        );
        assert_eq!(
            parse_packed_app_manifest(
                base_doc_app(
                    6,
                    r#"[{ "place": "document", "command": "jots-reset", "label": "Open in Loam" }]"#
                )
                .as_bytes()
            )
            .err(),
            Some("ui.menus[].label contains reserved shell name")
        );
    }

    #[test]
    fn connected_document_keys_v5_and_v6_validation() {
        let mounted = |version: i64, doc_body: &str| {
            format!(
                r#"{{
                    "manifest_version": {version},
                    "protocol": 1,
                    "afd_contract": "1.0",
                    "plugin": {{
                        "id": "vault",
                        "title": "Vault",
                        "version": "1.0.0",
                        "description": "Connected vault.",
                        "kind": "mounted",
                        "domains": ["vault"]
                    }},
                    "app": {{ "scope_levels": ["project"] }},
                    "mount": {{ "transport": "http", "prefix": "vault" }},
                    "ui": {{
                        "documents": [{{
                            "id": "vault",
                            "title": "Vault doc",
                            {doc_body}
                        }}]
                    }}
                }}"#
            )
        };
        let valid_body = r#"
            "list": { "command": "vault-list", "items": "docs", "kind": "kind" },
            "open": { "command": "vault-open", "id": "docId", "summary": "excerpt" },
            "create": { "command": "vault-create", "title": "name", "id": "id", "kind": "kind", "request": "reqId" },
            "rename": { "command": "vault-rename", "id": "docId", "title": "name" },
            "remove": { "command": "vault-remove", "id": "docId" },
            "restore": { "command": "vault-restore", "id": "docId" },
            "kinds": [{ "id": "note", "title": "Note" }]
        "#;
        // Valid in v5 and v6.
        assert!(parse_packed_app_manifest(mounted(5, valid_body).as_bytes()).is_ok());
        assert!(parse_packed_app_manifest(mounted(6, valid_body).as_bytes()).is_ok());
        // Refused in v4.
        assert_eq!(
            parse_packed_app_manifest(mounted(4, valid_body).as_bytes()).err(),
            Some("mounted app ui.documents requires manifest_version >= 5")
        );
        // Refused on non-mounted app.
        let native_with_list = r#"{
            "manifest_version": 6,
            "protocol": 1,
            "afd_contract": "1.0",
            "plugin": { "id": "jots", "title": "Jots", "version": "1.0.0", "description": "Jots.", "kind": "native", "domains": ["jots"] },
            "native": { "entry": "dist/index.js" },
            "ui": { "documents": [{ "id": "jots", "title": "Jot", "list": { "command": "jots-list", "items": "items" } }] }
        }"#;
        assert_eq!(
            parse_packed_app_manifest(native_with_list.as_bytes()).err(),
            Some("ui.documents connected keys are only valid on mounted apps")
        );
        // Refused on unknown key, bad field name, and bidi title in kinds.
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items", "extra": "x" }"#
                )
                .as_bytes()
            )
            .err(),
            Some("unknown key in ui.documents connected command")
        );
        assert_eq!(
            parse_packed_app_manifest(
                mounted(6, r#""list": { "command": "vault-list", "items": "1bad" }"#).as_bytes()
            )
            .err(),
            Some("invalid ui.documents field name")
        );
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items", "kind": "kind" }, "kinds": [{ "id": "note", "title": "Bad\u202etitle" }]"#
                )
                .as_bytes()
            )
            .err(),
            Some("invalid ui.documents[].kinds[].title")
        );
        // Refused on native/kit keys on mounted type, duplicate kinds, restore without remove, and kinds pairing.
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items" }, "editor": { "kit": "text" }"#
                )
                .as_bytes()
            )
            .err(),
            Some("unknown key in mounted ui.documents entry")
        );
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items" }, "restore": { "command": "vault-restore" }"#
                )
                .as_bytes()
            )
            .err(),
            Some("ui.documents[].restore requires remove")
        );
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items" }, "kinds": [{ "id": "note", "title": "Note" }]"#
                )
                .as_bytes()
            )
            .err(),
            Some("ui.documents[].list.kind must pair with kinds")
        );
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items", "kind": "kind" }, "create": { "command": "vault-create" }, "kinds": [{ "id": "note", "title": "Note" }]"#
                )
                .as_bytes()
            )
            .err(),
            Some("ui.documents[].create.kind must pair with kinds")
        );
        assert_eq!(
            parse_packed_app_manifest(
                mounted(
                    6,
                    r#""list": { "command": "vault-list", "items": "items", "kind": "kind" }, "kinds": [{ "id": "note", "title": "Note" }, { "id": "note", "title": "Other" }]"#
                )
                .as_bytes()
            )
            .err(),
            Some("duplicate ui.documents[].kinds[].id")
        );
    }

    #[test]
    fn zwj_in_kind_title_and_menu_label() {
        // ZWJ/ZWNJ (emoji joiner, Persian half-space) accepted in both kinds[].title and ui.menus[].label,
        // matching TypeScript's CONTROL = /[\p{Cc}\p{Bidi_Control}]/u.
        let mounted_zwj = r#"{
            "manifest_version": 6,
            "protocol": 1,
            "afd_contract": "1.0",
            "plugin": { "id": "vault", "title": "Vault", "version": "1.0.0", "description": "Vault.", "kind": "mounted", "domains": ["vault"] },
            "app": { "scope_levels": ["project"] },
            "mount": { "transport": "http", "prefix": "vault" },
            "ui": {
                "documents": [{
                    "id": "vault",
                    "title": "Vault doc",
                    "list": { "command": "vault-list", "items": "items", "kind": "kind" },
                    "kinds": [{ "id": "family", "title": "Team \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200Cnote" }]
                }]
            }
        }"#;
        assert!(parse_packed_app_manifest(mounted_zwj.as_bytes()).is_ok());

        let menu_zwj = r#"{
            "manifest_version": 6,
            "protocol": 1,
            "plugin": { "id": "jots", "title": "Jots", "version": "1.0.0", "description": "Jots.", "kind": "view", "domains": ["jots"] },
            "view": { "handlers": "dist/handlers.html" },
            "app": { "scope_levels": ["project"] },
            "grants": [],
            "commands": [{
                "name": "jots-reset",
                "title": "Reset",
                "description": "Reset.",
                "effects": ["store-write"],
                "input_schema": { "type": "object", "properties": { "document": { "type": "string" } }, "required": ["document"] }
            }],
            "ui": {
                "documents": [{
                    "id": "jot",
                    "title": "Jot",
                    "icon": "system/document",
                    "content_schema": { "type": "object" },
                    "content_version": 1,
                    "editor": { "entry": "dist/view.html" },
                    "binding": { "model": "command", "selection": "none", "locator": "none", "conflict": "last-writer-wins" },
                    "templates": [{ "id": "blank", "title": "Blank", "content": {} }],
                    "instance_commands": ["jots-reset"]
                }],
                "menus": [{ "place": "document", "command": "jots-reset", "label": "Mark \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67 ready\u200C" }]
            }
        }"#;
        assert!(parse_packed_app_manifest(menu_zwj.as_bytes()).is_ok());
    }
}
