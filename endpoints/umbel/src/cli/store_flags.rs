//! Command-specific CLI flag normalization for `store-move`, `store-move-abort`, `store-rebind`,
//! and `store-restore`.

/// Translate `umbel store move --state --to <backend>` (and `store move <space> --to <backend>`,
/// `store move-abort --state`, `store rebind --state`) flags into `key=value` pairs before
/// [`super::parse::split_flags`] runs.
pub(super) fn rewrite_store_move_flags(words: Vec<String>) -> Vec<String> {
    if !matches!(
        words.as_slice(),
        [d, a, ..] if d == "store" && (a == "move" || a == "move-abort" || a == "rebind")
    ) {
        return words;
    }
    let mut out = Vec::with_capacity(words.len());
    let mut iter = words.into_iter();
    if let Some(d) = iter.next() {
        out.push(d);
    }
    if let Some(a) = iter.next() {
        out.push(a);
    }
    while let Some(word) = iter.next() {
        if word == "--state" {
            out.push("state=true".to_owned());
        } else if word == "--to" {
            if let Some(val) = iter.next() {
                let encoded = serde_json::to_string(&val).unwrap_or(val);
                out.push(format!("to={encoded}"));
            } else {
                out.push(word);
            }
        } else if let Some(val) = word.strip_prefix("--to=") {
            let encoded = serde_json::to_string(val).unwrap_or_else(|_| val.to_owned());
            out.push(format!("to={encoded}"));
        } else {
            out.push(word);
        }
    }
    out
}

/// Translate command-specific CLI flags into AFD `key=value` arguments before `args::parse_input`.
///
/// Supports:
/// - `store-restore`: `--keys <path>` and `--keys=<path>` -> `keys=<path>`
/// - `store-move`: `--state` -> `state=true`, `<space>` -> `space=<space>`, `--to <backend>` /
///   `--to=<backend>` -> `to=<backend>`
/// - `store-move-abort`: `--state` -> `state=true`, `<space>` -> `space=<space>`
/// - `store-rebind`: `--state` -> `state=true`
pub(super) fn normalize_command_flags(command: &str, words: Vec<String>) -> Vec<String> {
    match command {
        "store-restore" => {
            let mut out = Vec::with_capacity(words.len());
            let mut iter = words.into_iter();
            while let Some(word) = iter.next() {
                if word == "--keys" {
                    if let Some(value) = iter.next() {
                        let encoded = serde_json::to_string(&value).unwrap_or(value);
                        out.push(format!("keys={encoded}"));
                    } else {
                        out.push(word);
                    }
                } else if let Some(value) = word.strip_prefix("--keys=") {
                    let encoded = serde_json::to_string(value).unwrap_or_else(|_| value.to_owned());
                    out.push(format!("keys={encoded}"));
                } else {
                    out.push(word);
                }
            }
            out
        }
        "store-rebind" => words
            .into_iter()
            .map(|word| {
                if word == "--state" {
                    "state=true".to_owned()
                } else {
                    word
                }
            })
            .collect(),
        "store-move" | "store-move-abort" => {
            let allow_to = command == "store-move";
            let mut out = Vec::with_capacity(words.len());
            let mut iter = words.into_iter();
            let mut saw_space = false;
            while let Some(word) = iter.next() {
                if word == "--state" {
                    out.push("state=true".to_owned());
                } else if allow_to && word == "--to" {
                    if let Some(value) = iter.next() {
                        let encoded = serde_json::to_string(&value).unwrap_or(value);
                        out.push(format!("to={encoded}"));
                    } else {
                        out.push(word);
                    }
                } else if allow_to && let Some(value) = word.strip_prefix("--to=") {
                    let encoded = serde_json::to_string(value).unwrap_or_else(|_| value.to_owned());
                    out.push(format!("to={encoded}"));
                } else if word.starts_with("space=") {
                    saw_space = true;
                    out.push(word);
                } else if !saw_space
                    && !word.contains('=')
                    && !word.starts_with('-')
                    && !word.trim_start().starts_with('{')
                {
                    saw_space = true;
                    let encoded = serde_json::to_string(&word).unwrap_or(word);
                    out.push(format!("space={encoded}"));
                } else {
                    out.push(word);
                }
            }
            out
        }
        _ => words,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::sync::Arc;

    use serde_json::Value;

    use super::*;
    use crate::cli::{Console, Environment, args, run};
    use crate::workspace::Overrides;
    use crate::{JournalPolicies, JournalPolicy};

    struct StdinConsole(Vec<u8>);

    impl Console for StdinConsole {
        fn is_interactive(&self) -> bool {
            false
        }

        fn ask(&self, _text: &str) -> bool {
            false
        }

        fn read_stdin(&self, limit: usize) -> std::io::Result<Vec<u8>> {
            let take = self.0.len().min(limit + 1);
            Ok(self.0[..take].to_vec())
        }
    }

    fn write_single_workspace() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("umbel.toml"),
            "config_version = 10\ndefault_space = \"main\"\n\n[principal]\nlocal_id = \"ada\"\n\n[spaces.main]\n",
        )
        .expect("write umbel.toml");
        dir
    }

    fn test_env(ws: &Path, stdin: Option<&str>) -> Environment {
        Environment {
            cwd: ws.to_path_buf(),
            workspace: Some(ws.as_os_str().to_os_string()),
            overrides: Overrides::default(),
            console: Arc::new(StdinConsole(
                stdin.map_or_else(Vec::new, |text| text.as_bytes().to_vec()),
            )),
            vars: BTreeMap::new(),
            clock: None,
        }
    }

    async fn run_json(
        ws: &Path,
        args_list: &[&str],
        stdin: Option<&str>,
        configure: impl FnOnce(crate::HostBuilder) -> crate::HostBuilder,
    ) -> (i32, Value) {
        let env = test_env(ws, stdin);
        let mut out = Vec::new();
        let code = run(args_list, &env, &mut out, configure).await;
        let json: Value = serde_json::from_slice(&out).unwrap_or_else(|err| {
            panic!(
                "CLI output was not JSON ({err}): {}",
                String::from_utf8_lossy(&out)
            )
        });
        (code, json)
    }

    #[test]
    fn store_move_and_abort_quote_json_keyword_positional_and_to_values() {
        let words = normalize_command_flags(
            "store-move",
            vec!["true".to_owned(), "--to".to_owned(), "null".to_owned()],
        );
        let parsed = args::parse_input(&words).expect("parse normalized store-move args");
        assert_eq!(parsed["space"], serde_json::json!("true"));
        assert_eq!(parsed["to"], serde_json::json!("null"));

        let eq_words = normalize_command_flags(
            "store-move",
            vec!["false".to_owned(), "--to=true".to_owned()],
        );
        let eq_parsed = args::parse_input(&eq_words).expect("parse normalized --to= args");
        assert_eq!(eq_parsed["space"], serde_json::json!("false"));
        assert_eq!(eq_parsed["to"], serde_json::json!("true"));

        let abort_words = normalize_command_flags("store-move-abort", vec!["null".to_owned()]);
        let abort_parsed =
            args::parse_input(&abort_words).expect("parse normalized store-move-abort args");
        assert_eq!(abort_parsed["space"], serde_json::json!("null"));

        let state_words = rewrite_store_move_flags(vec![
            "store".to_owned(),
            "move".to_owned(),
            "--state".to_owned(),
            "--to".to_owned(),
            "null".to_owned(),
        ]);
        let state_parsed = args::parse_input(&state_words[2..]).expect("parse --state --to args");
        assert_eq!(state_parsed["state"], serde_json::json!(true));
        assert_eq!(state_parsed["to"], serde_json::json!("null"));
    }

    #[test]
    fn store_restore_keys_stay_text() {
        for keys in ["2026", "true", "dir with space/memory.keys"] {
            for words in [
                vec!["--keys".to_owned(), keys.to_owned()],
                vec![format!("--keys={keys}")],
            ] {
                let words = normalize_command_flags("store-restore", words);
                let parsed = args::parse_input(&words).expect("parse store-restore args");
                assert_eq!(parsed["keys"], serde_json::json!(keys), "{words:?}");
            }
        }
    }

    #[test]
    fn call_store_rebind_takes_the_state_flag() {
        let state = normalize_command_flags("store-rebind", vec!["--state".to_owned()]);
        let parsed = args::parse_input(&state).expect("parse store-rebind args");
        assert_eq!(parsed, serde_json::json!({ "state": true }));
        // It moves nothing, so it takes no space and no `--to`.
        for word in ["main", "--to"] {
            let words = vec![word.to_owned()];
            assert_eq!(
                normalize_command_flags("store-rebind", words.clone()),
                words
            );
        }
    }

    #[tokio::test]
    async fn space_move_and_abort_enforce_required_journal_policy() {
        let ws = write_single_workspace();
        let state_dir = ws.path().join("state");
        std::fs::create_dir_all(&state_dir).expect("create state dir");
        // Make the write-ahead journal sink unavailable by placing a directory at its file path.
        std::fs::create_dir_all(state_dir.join("journal.ahead.jsonl"))
            .expect("block journal.ahead.jsonl with a directory");

        for (argv, stdin) in [
            (vec!["umbel", "store", "move-abort", "main"], None),
            (
                vec!["umbel", "call", "store-move-abort", "@-"],
                Some(r#"{"space":"main"}"#),
            ),
            (
                vec!["umbel", "store", "move", "main", "--to", "embedded"],
                None,
            ),
            (
                vec!["umbel", "call", "store-move", "@-"],
                Some(r#"{"space":"main","to":"embedded"}"#),
            ),
        ] {
            let (code, json) = run_json(ws.path(), &argv, stdin, |builder| {
                builder.with_journal_policies(
                    JournalPolicies::new()
                        .with("store-move", JournalPolicy::Required)
                        .with("store-move-abort", JournalPolicy::Required),
                )
            })
            .await;
            assert_ne!(
                code, 0,
                "expected failure for {argv:?} with unavailable sink: {json}"
            );
            assert_eq!(
                json["error"]["code"],
                serde_json::json!(crate::journal_policy::JOURNAL_UNAVAILABLE),
                "space command {argv:?} must fail closed on JournalPolicy::Required: {json}"
            );
        }
    }

    /// `store-keyring-verify` is a read: `journal.reads` is `off` by default, and an embedder's
    /// policy for it is journaled all the same.
    #[tokio::test]
    async fn keyring_verify_is_journaled_where_the_embedder_asks() {
        for policy in [None, Some(JournalPolicy::Required)] {
            let ws = write_single_workspace();
            let argv = ["umbel", "call", "store-keyring-verify", "from=copy"];
            let (code, json) = run_json(ws.path(), &argv, None, |builder| match policy {
                Some(policy) => builder.with_journal_policies(
                    JournalPolicies::new().with("store-keyring-verify", policy),
                ),
                None => builder,
            })
            .await;
            assert_ne!(code, 0, "there is no keyring to verify: {json}");
            let journal = std::fs::read_to_string(ws.path().join("state/journal.jsonl"));
            assert_eq!(
                journal.is_ok_and(|text| text.contains("store-keyring-verify")),
                policy.is_some(),
                "{json}"
            );
        }
    }

    #[tokio::test]
    async fn space_move_and_abort_enforce_single_mode_cutover_fence() {
        let ws = write_single_workspace();
        let state_dir = ws.path().join("state");
        std::fs::create_dir_all(&state_dir).expect("create state dir");
        std::fs::write(
            state_dir.join(umbel_store_embedded::state::STATE_CUTOVER_MARKER_REL),
            r#"{"state":"cutover","to":"pg1"}"#,
        )
        .expect("write state cutover marker");

        for (argv, stdin) in [
            (
                vec!["umbel", "store", "move", "main", "--to", "embedded"],
                None,
            ),
            (vec!["umbel", "store", "move-abort", "main"], None),
            (
                vec!["umbel", "call", "store-move-abort", "@-"],
                Some(r#"{"space":"main"}"#),
            ),
        ] {
            let (code, json) = run_json(ws.path(), &argv, stdin, |builder| builder).await;
            assert_ne!(
                code, 0,
                "expected cutover fence refusal for {argv:?}: {json}"
            );
            assert_eq!(
                json["error"]["code"],
                serde_json::json!(crate::workspace::codes::WORKSPACE_CONFIG_INVALID),
                "space command {argv:?} must fail deployment admission behind state cutover fence: {json}"
            );
        }
        assert!(
            !state_dir.join("spaces/main").exists(),
            "cutover-fenced space command must not recreate state/spaces/main"
        );
    }

    #[tokio::test]
    async fn mutually_exclusive_state_and_space_rejected_before_journal_preflight() {
        let ws = write_single_workspace();
        for (argv, stdin) in [
            (
                vec!["umbel", "store", "move-abort", "--state", "main"],
                None,
            ),
            (
                vec![
                    "umbel",
                    "call",
                    "store-move-abort",
                    "state=true",
                    "space=main",
                ],
                None,
            ),
            (
                vec!["umbel", "call", "store-move-abort", "@-"],
                Some(r#"{"state":true,"space":"main"}"#),
            ),
            (
                vec!["umbel", "store", "move", "--state", "main", "--to", "pg1"],
                None,
            ),
            (
                vec!["umbel", "call", "store-move", "@-"],
                Some(r#"{"state":true,"space":"main","to":"pg1"}"#),
            ),
        ] {
            let (code, json) = run_json(ws.path(), &argv, stdin, |builder| {
                builder.with_journal_policies(
                    JournalPolicies::new()
                        .with("store-move", JournalPolicy::Required)
                        .with("store-move-abort", JournalPolicy::Required),
                )
            })
            .await;
            assert_ne!(
                code, 0,
                "expected mutual-exclusion failure for {argv:?}: {json}"
            );
            assert_eq!(
                json["error"]["code"],
                serde_json::json!(afd::error_codes::VALIDATION_ERROR),
                "mutually exclusive state+space for {argv:?} must return VALIDATION_ERROR before journal preflight: {json}"
            );
            let msg = json["error"]["message"].as_str().unwrap_or("");
            assert!(
                msg.contains("mutually exclusive"),
                "expected mutual-exclusion message for {argv:?}, got: {msg}"
            );
        }
    }
}
