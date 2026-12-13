//! Phase 7 section 7.4 generated reference pages (`docs/guides/reference/{manifest,grants,errors}.md`)
//! and section 7.5 item 7 (`README.md` Rust toolchain pin matches `rust-toolchain.toml`).

use std::fs;
use std::path::{Path, PathBuf};

fn umbel_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

#[test]
fn generated_references_match_committed_pages() {
    let dir = umbel_root().join("docs/guides/reference");
    if std::env::var_os("UMBEL_UPDATE_GUIDES").is_some() {
        umbel::guide_reference::write_all(&dir).expect("write generated guide references");
        return;
    }
    for (name, expected) in umbel::guide_reference::render_all() {
        let path = dir.join(name);
        let actual = fs::read_to_string(&path).unwrap_or_else(|error| {
            panic!(
                "missing generated reference {}: {error}; run `UMBEL_UPDATE_GUIDES=1 cargo test -p umbel --test it -- guide_references`",
                path.display()
            )
        });
        assert_eq!(
            actual,
            expected,
            "{} drifted from the binary's tables; run `UMBEL_UPDATE_GUIDES=1 cargo test -p umbel --test it -- guide_references` (or `umbel guide reference dir=docs/guides/reference`)",
            path.display()
        );
    }
}

#[cfg(feature = "cli")]
#[tokio::test]
async fn guide_reference_cli_writes_all_three_pages_outside_a_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let out_dir = dir.path().join("ref-out");
    let env = umbel::cli::Environment {
        cwd: dir.path().to_path_buf(),
        workspace: None,
        overrides: umbel::workspace::Overrides::default(),
        console: crate::support::Scripted::no_terminal(),
        vars: std::collections::BTreeMap::new(),
        clock: None,
    };
    let mut stdout = Vec::new();
    let code = umbel::cli::run(
        [
            "umbel".to_owned(),
            "guide".to_owned(),
            "reference".to_owned(),
            format!("dir={}", out_dir.display()),
        ],
        &env,
        &mut stdout,
        |builder| builder,
    )
    .await;
    let body: serde_json::Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(code, 0, "{body}");
    assert_eq!(body["success"], true, "{body}");
    assert_eq!(
        body["data"]["files"],
        serde_json::json!(["manifest.md", "grants.md", "errors.md"])
    );
    for (name, expected) in umbel::guide_reference::render_all() {
        let written = fs::read_to_string(out_dir.join(name)).unwrap();
        assert_eq!(written, expected, "{name}");
    }
}

#[test]
fn errors_reference_covers_every_host_error_code_constant() {
    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .expect("read src dir")
            .map(|r| r.expect("dir entry"))
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                if path.file_name().and_then(|n| n.to_str()) == Some("guide_reference") {
                    continue;
                }
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    let rendered = umbel::guide_reference::render_errors();
    let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&src_dir, &mut files);
    let mut checked = 0usize;
    for file in files {
        let text = fs::read_to_string(&file).expect("read rust source");
        for line in text.lines() {
            let trimmed = line.trim();
            let rest = trimmed
                .strip_prefix("pub const ")
                .or_else(|| trimmed.strip_prefix("pub(crate) const "))
                .or_else(|| trimmed.strip_prefix("const "));
            let Some(rest) = rest else {
                continue;
            };
            let Some((name, rhs)) = rest.split_once(": &str = \"") else {
                continue;
            };
            let Some(value) = rhs.strip_suffix("\";") else {
                continue;
            };
            if name != value
                || !name
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
            {
                continue;
            }
            // Skip non-error string constants such as `WORKSPACE_ENV`.
            if matches!(name, "WORKSPACE_ENV") {
                continue;
            }
            checked += 1;
            assert!(
                rendered.contains(&format!("`{name}`")),
                "error code `{name}` from {} is missing from `errors.md`; add it to `src/guide_reference/errors.rs`",
                file.display()
            );
        }
    }
    assert!(
        checked >= 100,
        "expected at least 100 error code constants across host modules, found {checked}"
    );
}

#[test]
fn readme_rust_toolchain_line_matches_rust_toolchain_toml() {
    let toolchain = include_str!("../../rust-toolchain.toml");
    let channel = toolchain
        .lines()
        .find_map(|line| {
            line.trim()
                .strip_prefix("channel = \"")
                .and_then(|rest| rest.strip_suffix('"'))
        })
        .expect("channel in rust-toolchain.toml");
    let readme = include_str!("../../README.md");
    assert!(
        readme.contains(&format!("rust-toolchain.toml` pins {channel}")),
        "endpoints/umbel/README.md must match rust-toolchain.toml channel {channel}"
    );
}
