//! Guide-walk and `build-umbel-plugins` cross-check suite (phase 7 specification, sections 6.3,
//! 7.1–7.3, and 9.2).
//!
//! Static checks run on every platform (including Windows):
//! - Every page under `endpoints/umbel/docs/guides/` begins with a `Reader:` line.
//! - Every shell/command code block carries an explicit `<!-- guide-walk: install -->`,
//!   `<!-- guide-walk: run -->`, or `<!-- not-run: <reason> -->` marker.
//! - Per-page `not-run` counts match the committed allowances (`quickstart.md` is 0).
//! - Every guide link and CLI command in `endpoints/umbel/src/skills/build-umbel-plugins/SKILL.md`
//!   resolves to a real guide page/heading and a command executed by the guide walk.
//!
//! The shell-executing walk (`walk_all_guides`, Unix: Linux on PRs and merge queue, macOS on
//! schedule and dispatch) executes every `install` and `run` block in order in an isolated scratch
//! directory against the built `umbel-first-party` and `umbel-hook` binaries (offline mode,
//! packing a local `.tar.gz` + `SHA256SUMS` and appending `umbel_path=<checkout>` to `plugin new`)
//! or verbatim against a published release when `UMBEL_GUIDE_WALK_RELEASE=<tag>` is set.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;

use serde_json::Value;

/// Expected `not-run` counts per page relative to `endpoints/umbel/docs/guides/`.
///
/// Checked strictly (`actual == expected`) so neither silent growth nor stale allowances pass
/// unnoticed. `quickstart.md` MUST remain `0` (phase 7 spec, section 7.3).
const NOT_RUN_ALLOWANCES: &[(&str, usize)] = &[
    ("README.md", 0),
    ("compiled-plugins.md", 0),
    ("component-plugins.md", 0),
    ("connectors.md", 0),
    ("deploy.md", 3),
    ("install.md", 4),
    ("mounted-servers.md", 0),
    ("packs-and-skills.md", 0),
    ("quickstart.md", 0),
    ("reference/errors.md", 0),
    ("reference/grants.md", 0),
    ("reference/manifest.md", 0),
];

const REQUIRED_PAGES: &[&str] = &[
    "README.md",
    "install.md",
    "quickstart.md",
    "component-plugins.md",
    "compiled-plugins.md",
    "mounted-servers.md",
    "packs-and-skills.md",
    "connectors.md",
    "deploy.md",
    "reference/manifest.md",
    "reference/grants.md",
    "reference/errors.md",
];

const COMMAND_FENCE_LANGS: &[&str] = &[
    "sh",
    "bash",
    "shell",
    "zsh",
    "powershell",
    "ps1",
    "cmd",
    "bat",
];

#[derive(Debug, Clone, PartialEq, Eq)]
enum BlockKind {
    Install,
    Run,
    NotRun(String),
}

#[derive(Debug, Clone)]
struct CommandBlock {
    line: usize,
    lang: String,
    kind: BlockKind,
    body: String,
    expect_json: Option<(usize, Value)>,
}

#[derive(Debug)]
struct ParsedPage {
    rel_path: String,
    reader_line: String,
    headings: BTreeSet<String>,
    blocks: Vec<CommandBlock>,
}

fn umbel_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("first-party lives under endpoints/umbel")
        .to_path_buf()
}

fn guides_root() -> PathBuf {
    umbel_root().join("docs").join("guides")
}

fn collect_markdown_files(root: &Path) -> Vec<(String, PathBuf)> {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("read dir {}: {e}", dir.display()))
            .map(|res| res.expect("dir entry"))
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                walk(base, &path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("md") {
                let rel = path
                    .strip_prefix(base)
                    .expect("path inside base")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((rel, path));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn github_heading_anchor(heading: &str) -> String {
    let mut out = String::new();
    for ch in heading.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if ch == ' ' || ch == '-' {
            out.push('-');
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Marker {
    Install,
    Run,
    Expect,
    NotRun(String),
}

fn parse_marker(line: &str) -> Result<Option<Marker>, String> {
    let trimmed = line.trim();
    let Some(inner) = trimmed
        .strip_prefix("<!--")
        .and_then(|rest| rest.strip_suffix("-->"))
    else {
        return Ok(None);
    };
    let inner = inner.trim();
    if inner == "guide-walk: install" {
        return Ok(Some(Marker::Install));
    }
    if inner == "guide-walk: run" {
        return Ok(Some(Marker::Run));
    }
    if inner == "guide-walk: expect" {
        return Ok(Some(Marker::Expect));
    }
    if let Some(reason) = inner.strip_prefix("not-run:") {
        let reason = reason.trim();
        if reason.is_empty() {
            return Err("`<!-- not-run: ... -->` must state a non-empty reason".to_owned());
        }
        return Ok(Some(Marker::NotRun(reason.to_owned())));
    }
    if inner.starts_with("guide-walk:") || inner.starts_with("not-run") {
        return Err(format!("unrecognized guide-walk marker: `{trimmed}`"));
    }
    Ok(None)
}

fn parse_guide_page(rel_path: &str, content: &str) -> Result<ParsedPage, String> {
    let lines: Vec<&str> = content.lines().collect();
    let reader_line = lines
        .iter()
        .copied()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_owned();
    if !reader_line.starts_with("Reader: ") {
        return Err(format!(
            "{rel_path}: first non-empty line must start with `Reader: `, found `{reader_line}`"
        ));
    }

    let mut headings = BTreeSet::new();
    let mut blocks: Vec<CommandBlock> = Vec::new();
    let mut pending_marker: Option<(usize, Marker)> = None;
    let mut i = 0usize;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        let line_no = i + 1;

        if let Some(rest) = trimmed.strip_prefix('#') {
            let title = rest.trim_start_matches('#').trim();
            if !title.is_empty() {
                headings.insert(github_heading_anchor(title));
            }
            if let Some((m_line, m)) = pending_marker.take() {
                return Err(format!(
                    "{rel_path}:{m_line}: dangling marker `{m:?}` before heading `{trimmed}`"
                ));
            }
            i += 1;
            continue;
        }

        if let Some(marker) =
            parse_marker(trimmed).map_err(|e| format!("{rel_path}:{line_no}: {e}"))?
        {
            if let Some((prev_line, prev)) = pending_marker.replace((line_no, marker)) {
                return Err(format!(
                    "{rel_path}:{prev_line}: marker `{prev:?}` was not followed by a fenced code block"
                ));
            }
            i += 1;
            continue;
        }

        if let Some(fence_rest) = trimmed.strip_prefix("```") {
            let lang = fence_rest
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            let start_line = line_no;
            i += 1;
            let mut body_lines = Vec::new();
            let mut closed = false;
            while i < lines.len() {
                if lines[i].trim() == "```" {
                    closed = true;
                    i += 1;
                    break;
                }
                body_lines.push(lines[i]);
                i += 1;
            }
            if !closed {
                return Err(format!(
                    "{rel_path}:{start_line}: unclosed fenced code block"
                ));
            }
            if lang.is_empty() {
                return Err(format!(
                    "{rel_path}:{start_line}: untagged fenced code block; tag every opening fence with a language (e.g. `sh`, `toml`, `json`, `rust`)"
                ));
            }
            let body = body_lines.join("\n");
            let is_command = COMMAND_FENCE_LANGS.contains(&lang.as_str());
            match pending_marker.take() {
                Some((_, Marker::Install)) => {
                    if !is_command {
                        return Err(format!(
                            "{rel_path}:{start_line}: `guide-walk: install` must precede a shell block, got `{lang}`"
                        ));
                    }
                    blocks.push(CommandBlock {
                        line: start_line,
                        lang,
                        kind: BlockKind::Install,
                        body,
                        expect_json: None,
                    });
                }
                Some((_, Marker::Run)) => {
                    if !is_command {
                        return Err(format!(
                            "{rel_path}:{start_line}: `guide-walk: run` must precede a shell block, got `{lang}`"
                        ));
                    }
                    blocks.push(CommandBlock {
                        line: start_line,
                        lang,
                        kind: BlockKind::Run,
                        body,
                        expect_json: None,
                    });
                }
                Some((_, Marker::NotRun(reason))) => {
                    if !is_command {
                        return Err(format!(
                            "{rel_path}:{start_line}: `not-run` must precede a command block, got `{lang}`"
                        ));
                    }
                    blocks.push(CommandBlock {
                        line: start_line,
                        lang,
                        kind: BlockKind::NotRun(reason),
                        body,
                        expect_json: None,
                    });
                }
                Some((_, Marker::Expect)) => {
                    if lang != "json" {
                        return Err(format!(
                            "{rel_path}:{start_line}: `guide-walk: expect` must precede a `json` block, got `{lang}`"
                        ));
                    }
                    let expected: Value = serde_json::from_str(&body).map_err(|e| {
                        format!(
                            "{rel_path}:{start_line}: invalid JSON in `guide-walk: expect`: {e}"
                        )
                    })?;
                    let Some(prev) = blocks.last_mut() else {
                        return Err(format!(
                            "{rel_path}:{start_line}: `guide-walk: expect` has no preceding command block"
                        ));
                    };
                    if matches!(prev.kind, BlockKind::NotRun(_)) {
                        return Err(format!(
                            "{rel_path}:{start_line}: `guide-walk: expect` cannot follow a `not-run` block"
                        ));
                    }
                    if prev.expect_json.is_some() {
                        return Err(format!(
                            "{rel_path}:{start_line}: duplicate `guide-walk: expect` for one command block"
                        ));
                    }
                    prev.expect_json = Some((start_line, expected));
                }
                None => {
                    if is_command {
                        return Err(format!(
                            "{rel_path}:{start_line}: unmarked `{lang}` command block; add `<!-- guide-walk: run -->`, `<!-- guide-walk: install -->`, or `<!-- not-run: <reason> -->`"
                        ));
                    }
                }
            }
            continue;
        }

        if !trimmed.is_empty()
            && let Some((m_line, m)) = pending_marker.take()
        {
            return Err(format!(
                "{rel_path}:{m_line}: marker `{m:?}` must be immediately followed by a fenced code block, found `{trimmed}`"
            ));
        }

        i += 1;
    }

    if let Some((m_line, m)) = pending_marker {
        return Err(format!(
            "{rel_path}:{m_line}: trailing marker `{m:?}` at end of file"
        ));
    }

    Ok(ParsedPage {
        rel_path: rel_path.to_owned(),
        reader_line,
        headings,
        blocks,
    })
}

fn check_not_run_allowances(pages: &[ParsedPage]) -> Result<(), String> {
    let allowances: BTreeMap<&str, usize> = NOT_RUN_ALLOWANCES.iter().copied().collect();
    if allowances.get("quickstart.md").copied() != Some(0) {
        return Err("quickstart.md `not-run` allowance must be 0".to_owned());
    }
    let mut seen = BTreeSet::new();
    for page in pages {
        seen.insert(page.rel_path.as_str());
        let actual = page
            .blocks
            .iter()
            .filter(|b| matches!(b.kind, BlockKind::NotRun(_)))
            .count();
        let Some(&allowed) = allowances.get(page.rel_path.as_str()) else {
            return Err(format!(
                "{}: page is missing from NOT_RUN_ALLOWANCES (has {actual} `not-run` blocks)",
                page.rel_path
            ));
        };
        if actual != allowed {
            return Err(format!(
                "{}: found {actual} `not-run` blocks, expected exactly {allowed}",
                page.rel_path
            ));
        }
    }
    for &path in allowances.keys() {
        if !seen.contains(path) {
            return Err(format!(
                "stale entry in NOT_RUN_ALLOWANCES: `{path}` does not exist under docs/guides/"
            ));
        }
    }
    Ok(())
}

fn check_json_subset(actual: &Value, expected: &Value, path: &str) -> Result<(), String> {
    match (actual, expected) {
        (Value::Object(act), Value::Object(exp)) => {
            for (k, exp_v) in exp {
                let child = format!("{path}.{k}");
                let Some(act_v) = act.get(k) else {
                    return Err(format!("missing expected field `{child}` in {actual}"));
                };
                check_json_subset(act_v, exp_v, &child)?;
            }
            Ok(())
        }
        (Value::Array(act), Value::Array(exp)) => {
            for (idx, e) in exp.iter().enumerate() {
                let matched = act
                    .iter()
                    .any(|a| check_json_subset(a, e, &format!("{path}[{idx}]")).is_ok());
                if !matched {
                    return Err(format!(
                        "expected array element `{path}[{idx}]` ({e}) not found in {actual}"
                    ));
                }
            }
            Ok(())
        }
        _ => {
            if actual == expected {
                Ok(())
            } else {
                Err(format!(
                    "value mismatch at `{path}`: got {actual}, expected {expected}"
                ))
            }
        }
    }
}

fn parse_last_json_value(stdout: &str) -> Result<Value, String> {
    let mut stream = serde_json::Deserializer::from_str(stdout).into_iter::<Value>();
    let mut last = None;
    for item in &mut stream {
        let value =
            item.map_err(|e| format!("failed to parse JSON stdout: {e}\nstdout:\n{stdout}"))?;
        last = Some(value);
    }
    last.ok_or_else(|| format!("expected JSON on stdout, got empty output:\n{stdout}"))
}

/// Extract normalized Umbel CLI command signatures (e.g. `plugin new`, `workspace doctor`, `call`,
/// `skill list`) from a shell line or inline code snippet.
fn extract_umbel_subcommand(snippet: &str) -> Option<String> {
    let tokens: Vec<&str> = snippet.split_whitespace().collect();
    let bin_idx = tokens.iter().position(|tok| {
        let base = tok.rsplit('/').next().unwrap_or(tok);
        base == "umbel-first-party"
            || base == "umbel"
            || base.starts_with("umbel-<")
            || (base.starts_with("umbel-") && base != "umbel-hook")
    })?;
    let mut idx = bin_idx + 1;
    while idx < tokens.len() {
        let tok = tokens[idx];
        if tok == "--workspace" {
            idx += 2;
            continue;
        }
        if tok.starts_with("--workspace=") {
            idx += 1;
            continue;
        }
        if tok.starts_with('-') {
            return Some(tok.to_owned());
        }
        let first = tok;
        if matches!(first, "plugin" | "workspace" | "skill" | "store")
            && let Some(second) = tokens.get(idx + 1)
            && !second.starts_with('-')
            && !second.contains('=')
        {
            return Some(format!("{first} {second}"));
        }
        return Some(first.to_owned());
    }
    None
}

fn collect_skill_guide_links(skill_md: &str) -> Vec<(String, Option<String>)> {
    const PREFIX: &str = "https://github.com/lushly-dev/afd/blob/main/endpoints/umbel/docs/guides/";
    let mut links = Vec::new();
    let mut rest = skill_md;
    while let Some(pos) = rest.find(PREFIX) {
        let after = &rest[pos + PREFIX.len()..];
        let end = after
            .find(|c: char| c == ')' || c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(after.len());
        let raw = &after[..end];
        if let Some((file, anchor)) = raw.split_once('#') {
            links.push((file.to_owned(), Some(anchor.to_owned())));
        } else {
            links.push((raw.to_owned(), None));
        }
        rest = &after[end..];
    }
    links
}

fn collect_skill_umbel_commands(skill_md: &str) -> BTreeSet<String> {
    let mut cmds = BTreeSet::new();
    let mut in_sh = false;
    for line in skill_md.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("```") {
            let lang = rest.split_whitespace().next().unwrap_or("");
            in_sh = !in_sh && COMMAND_FENCE_LANGS.contains(&lang);
            continue;
        }
        if in_sh {
            if let Some(sig) = extract_umbel_subcommand(trimmed) {
                cmds.insert(sig);
            }
            continue;
        }
        // Scan inline backtick spans for CLI invocations.
        let mut rest = line;
        while let Some(start) = rest.find('`') {
            let after = &rest[start + 1..];
            let Some(end) = after.find('`') else {
                break;
            };
            let span = &after[..end];
            if let Some(sig) = extract_umbel_subcommand(span) {
                cmds.insert(sig);
            }
            rest = &after[end + 1..];
        }
    }
    cmds
}

fn collect_walked_umbel_commands(pages: &[ParsedPage]) -> BTreeSet<String> {
    let mut cmds = BTreeSet::new();
    for page in pages {
        for block in &page.blocks {
            if matches!(block.kind, BlockKind::NotRun(_)) {
                continue;
            }
            for line in block.body.lines() {
                if let Some(sig) = extract_umbel_subcommand(line.trim()) {
                    cmds.insert(sig);
                }
            }
        }
    }
    cmds
}

fn rewrite_offline_install_script(body: &str, release_dir: &Path) -> String {
    let release_str = release_dir.display().to_string();
    let mut out = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("curl ") && trimmed.contains("${ARCHIVE}") {
            out.push(format!(
                "cp \"{release_str}/${{ARCHIVE}}\" \"./${{ARCHIVE}}\""
            ));
        } else if trimmed.starts_with("curl ") && trimmed.contains("SHA256SUMS") {
            out.push(format!("cp \"{release_str}/SHA256SUMS\" \"./SHA256SUMS\""));
        } else {
            out.push(line.to_owned());
        }
    }
    out.join("\n")
}

fn rewrite_offline_run_script(body: &str, umbel_dir: &Path) -> String {
    let umbel_str = umbel_dir.display().to_string();
    let mut out = Vec::new();
    for line in body.lines() {
        if line.contains("plugin new ") && !line.contains("umbel_path=") {
            out.push(format!("{line} umbel_path='{umbel_str}'"));
        } else {
            out.push(line.to_owned());
        }
    }
    out.join("\n")
}

fn collect_relative_guide_links(markdown: &str) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for line in markdown.lines() {
        if line.trim().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let mut rest = line;
        while let Some(open) = rest.find("](") {
            let after = &rest[open + 2..];
            let Some(close) = after.find(')') else {
                break;
            };
            let target = after[..close].trim();
            if !target.is_empty()
                && !target.starts_with("http://")
                && !target.starts_with("https://")
                && !target.starts_with("mailto:")
            {
                let (file, anchor) = match target.split_once('#') {
                    Some((f, a)) => (f.to_owned(), Some(a.to_owned())),
                    None => (target.to_owned(), None),
                };
                out.push((file, anchor));
            }
            rest = &after[close + 1..];
        }
    }
    out
}

fn resolve_guide_relative_path(from_rel: &str, link_file: &str) -> String {
    if link_file.is_empty() {
        return from_rel.to_owned();
    }
    let mut parts: Vec<&str> = from_rel
        .rsplit_once('/')
        .map(|(dir, _)| dir.split('/').collect())
        .unwrap_or_default();
    for seg in link_file.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

#[test]
fn all_guide_pages_have_reader_lines_markers_and_exact_allowances() {
    let root = guides_root();
    let files = collect_markdown_files(&root);
    let found: BTreeSet<&str> = files.iter().map(|(rel, _)| rel.as_str()).collect();
    for &required in REQUIRED_PAGES {
        assert!(
            found.contains(required),
            "missing required guide page `{required}` under {}",
            root.display()
        );
    }

    let mut pages = Vec::new();
    let mut raw_contents: BTreeMap<String, String> = BTreeMap::new();
    let mut headings_by_page: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (rel, path) in &files {
        let content =
            fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        let parsed =
            parse_guide_page(rel, &content).unwrap_or_else(|e| panic!("guide check failed: {e}"));
        assert!(
            matches!(
                parsed.reader_line.as_str(),
                "Reader: Author." | "Reader: Deployer." | "Reader: Author and deployer."
            ),
            "{rel}: unexpected Reader line `{}`",
            parsed.reader_line
        );
        headings_by_page.insert(rel.clone(), parsed.headings.clone());
        raw_contents.insert(rel.clone(), content);
        pages.push(parsed);
    }

    check_not_run_allowances(&pages).unwrap_or_else(|e| panic!("{e}"));

    // Every relative link between guide pages (and every #anchor) must resolve.
    for (rel, content) in &raw_contents {
        for (link_file, anchor) in collect_relative_guide_links(content) {
            if !link_file.is_empty() && !link_file.ends_with(".md") {
                continue;
            }
            let target = resolve_guide_relative_path(rel, &link_file);
            let headings = headings_by_page.get(&target).unwrap_or_else(|| {
                panic!(
                    "{rel}: relative guide link `{link_file}` resolved to missing page `{target}`"
                )
            });
            if let Some(anchor) = anchor {
                assert!(
                    headings.contains(&anchor),
                    "{rel}: relative guide link `{link_file}#{anchor}` targets missing heading in `{target}` (available: {headings:?})"
                );
            }
        }
    }

    // Default release version in install.md and quickstart.md must stay pinned to this binary's version.
    let pkg_version = env!("CARGO_PKG_VERSION");
    let expected_default = format!("VERSION=\"${{UMBEL_VERSION:-{pkg_version}}}\"");
    for page_name in ["install.md", "quickstart.md"] {
        let text = raw_contents
            .get(page_name)
            .unwrap_or_else(|| panic!("missing {page_name}"));
        assert!(
            text.contains(&expected_default),
            "{page_name} must default UMBEL_VERSION to {pkg_version} (`{expected_default}`)"
        );
    }
}

#[test]
fn build_umbel_plugins_skill_links_and_commands_match_the_guide_walk() {
    let root = guides_root();
    let files = collect_markdown_files(&root);
    let mut pages_by_path: BTreeMap<String, ParsedPage> = BTreeMap::new();
    let mut all_pages = Vec::new();
    for (rel, path) in &files {
        let content =
            fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        let parsed =
            parse_guide_page(rel, &content).unwrap_or_else(|e| panic!("guide parse failed: {e}"));
        pages_by_path.insert(rel.clone(), parse_guide_page(rel, &content).unwrap());
        all_pages.push(parsed);
    }

    let skill_path = umbel_root()
        .join("src")
        .join("skills")
        .join("build-umbel-plugins")
        .join("SKILL.md");
    let skill_md = fs::read_to_string(&skill_path)
        .unwrap_or_else(|e| panic!("read {}: {e}", skill_path.display()));

    let links = collect_skill_guide_links(&skill_md);
    assert!(
        !links.is_empty(),
        "build-umbel-plugins/SKILL.md must link to endpoints/umbel/docs/guides/ pages"
    );
    for (rel, anchor) in &links {
        let page = pages_by_path.get(rel).unwrap_or_else(|| {
            panic!("build-umbel-plugins/SKILL.md links to missing guide page `{rel}`")
        });
        if let Some(anchor) = anchor {
            assert!(
                page.headings.contains(anchor),
                "build-umbel-plugins/SKILL.md links to missing heading `#{anchor}` in `{rel}` (available: {:?})",
                page.headings
            );
        }
    }

    let skill_cmds = collect_skill_umbel_commands(&skill_md);
    assert!(
        !skill_cmds.is_empty(),
        "build-umbel-plugins/SKILL.md must show Umbel CLI commands"
    );
    let walked_cmds = collect_walked_umbel_commands(&all_pages);
    for cmd in &skill_cmds {
        assert!(
            walked_cmds.contains(cmd),
            "build-umbel-plugins/SKILL.md shows command `{cmd}` which no guide-walk block executes (walked: {:?})",
            walked_cmds
        );
    }
}

#[test]
fn parser_rejects_unmarked_shell_block() {
    let md = "Reader: Author.\n\n```sh\necho oops\n```\n";
    let err = parse_guide_page("bad.md", md).expect_err("unmarked block must fail");
    assert!(err.contains("unmarked `sh` command block"), "{err}");
}

#[test]
fn parser_rejects_untagged_code_fence() {
    let md = "Reader: Author.\n\n```\necho sneaky\n```\n";
    let err = parse_guide_page("untagged.md", md).expect_err("untagged fence must fail");
    assert!(err.contains("untagged fenced code block"), "{err}");
}

#[test]
fn parser_rejects_not_run_over_allowance_including_quickstart_zero() {
    let md = "Reader: Author.\n\n<!-- not-run: skipped -->\n```sh\necho nope\n```\n";
    let page = parse_guide_page("quickstart.md", md).expect("valid syntax");
    let err = check_not_run_allowances(&[page]).expect_err("quickstart not-run > 0 must fail");
    assert!(err.contains("quickstart.md"), "{err}");
    assert!(err.contains("expected exactly 0"), "{err}");
}

#[test]
fn json_subset_check_rejects_mismatched_field() {
    let actual = serde_json::json!({"success": true, "data": {"greeting": "Hi, Ada!"}});
    let expected = serde_json::json!({"success": true, "data": {"greeting": "Hello, Ada!"}});
    let err = check_json_subset(&actual, &expected, "$").expect_err("mismatch must fail");
    assert!(err.contains("$.data.greeting"), "{err}");
}

#[test]
fn json_subset_check_rejects_missing_array_element() {
    let actual =
        serde_json::json!({"data": {"skills": [{"name": "setup-umbel", "origin": "host"}]}});
    let expected =
        serde_json::json!({"data": {"skills": [{"name": "greeter-guide", "origin": "plugin"}]}});
    let err = check_json_subset(&actual, &expected, "$").expect_err("missing element must fail");
    assert!(err.contains("greeter-guide"), "{err}");
}

#[test]
fn offline_rewriters_preserve_checksum_and_inject_umbel_path() {
    let install = "curl -fsSLO \"https://example.invalid/${ARCHIVE}\"\ncurl -fsSLO \"https://example.invalid/SHA256SUMS\"\ngrep \"  ${ARCHIVE}\\$\" SHA256SUMS | sha256sum -c -\ntar -xzf \"${ARCHIVE}\" -C \"${HOME}/.local/bin\" umbel-first-party umbel-hook";
    let rewritten = rewrite_offline_install_script(install, Path::new("/tmp/rel"));
    assert!(!rewritten.contains("curl "), "{rewritten}");
    assert!(
        rewritten.contains("cp \"/tmp/rel/${ARCHIVE}\""),
        "{rewritten}"
    );
    assert!(rewritten.contains("sha256sum -c -"), "{rewritten}");
    assert!(rewritten.contains("tar -xzf"), "{rewritten}");

    let run = "umbel-first-party plugin new kind=component id=greeter dir=./greeter";
    let rewritten_run = rewrite_offline_run_script(run, Path::new("/repo/endpoints/umbel"));
    assert!(
        rewritten_run.contains("umbel_path='/repo/endpoints/umbel'"),
        "{rewritten_run}"
    );
}

#[cfg(unix)]
fn current_unix_target() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "x86_64-unknown-linux-gnu",
        ("linux", "aarch64") => "aarch64-unknown-linux-gnu",
        ("macos", _) => "universal-apple-darwin",
        (os, arch) => panic!("unsupported Unix target for guide walk: {os}-{arch}"),
    }
}

#[cfg(unix)]
fn resolve_hook_binary(first_party_bin: &Path) -> PathBuf {
    if let Ok(explicit) = std::env::var("UMBEL_GUIDE_WALK_HOOK_BIN")
        && !explicit.is_empty()
    {
        let p = PathBuf::from(explicit);
        assert!(
            p.is_file(),
            "UMBEL_GUIDE_WALK_HOOK_BIN does not exist: {}",
            p.display()
        );
        return p;
    }
    let sibling = first_party_bin
        .parent()
        .expect("binary has parent dir")
        .join("umbel-hook");
    if sibling.is_file() {
        return sibling;
    }
    let status = Command::new("cargo")
        .args([
            "build",
            "--locked",
            "-p",
            "umbel-hook",
            "--bin",
            "umbel-hook",
        ])
        .current_dir(umbel_root())
        .status()
        .expect("invoke cargo build for umbel-hook");
    assert!(status.success(), "cargo build -p umbel-hook failed");
    assert!(
        sibling.is_file(),
        "expected built umbel-hook at {}",
        sibling.display()
    );
    sibling
}

#[cfg(unix)]
fn repo_root() -> PathBuf {
    umbel_root()
        .parent()
        .expect("endpoints dir")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

#[cfg(unix)]
fn pack_offline_release(
    release_dir: &Path,
    version: &str,
    first_party_bin: &Path,
    hook_bin: &Path,
) {
    fs::create_dir_all(release_dir).expect("create release dir");
    let target = current_unix_target();
    let stem = format!("umbel-{version}-{target}");
    let archive_name = format!("{stem}.tar.gz");

    // On Linux, invoke the real release packer so the offline archive layout (`<stem>/...`,
    // LICENSE, README.md, checksum) cannot drift from `scripts/pack-umbel-release.py`.
    // On single-arch macOS runners (`macos-latest`), `pack-umbel-release.py` expects a universal
    // fat Mach-O binary (`lipo`), so pack the exact same `<stem>/` directory layout directly.
    if std::env::consts::OS == "linux" {
        let root = repo_root();
        let packer = root.join("scripts").join("pack-umbel-release.py");
        let output = Command::new("python3")
            .args([
                packer.to_str().expect("utf8 packer path"),
                "pack",
                "--root",
                root.to_str().expect("utf8 root path"),
                "--target",
                target,
                "--binary",
                first_party_bin.to_str().expect("utf8 first-party path"),
                "--hook-binary",
                hook_bin.to_str().expect("utf8 hook path"),
                "--version",
                version,
                "--output-dir",
                release_dir.to_str().expect("utf8 release dir"),
                "--source-date-epoch",
                "0",
            ])
            .output()
            .expect("invoke scripts/pack-umbel-release.py");
        assert!(
            output.status.success(),
            "pack-umbel-release.py failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let checksum = fs::read_to_string(release_dir.join(format!("{archive_name}.sha256")))
            .expect("read packer sha256");
        fs::write(release_dir.join("SHA256SUMS"), checksum).expect("write SHA256SUMS");
        return;
    }

    let staging = release_dir.join("staging");
    let stem_dir = staging.join(&stem);
    fs::create_dir_all(&stem_dir).expect("create staging stem dir");
    fs::copy(first_party_bin, stem_dir.join("umbel-first-party")).expect("copy umbel-first-party");
    fs::copy(hook_bin, stem_dir.join("umbel-hook")).expect("copy umbel-hook");
    fs::copy(repo_root().join("LICENSE"), stem_dir.join("LICENSE")).expect("copy LICENSE");

    let archive_path = release_dir.join(&archive_name);
    let tar_status = Command::new("tar")
        .args([
            "-czf",
            archive_path.to_str().expect("utf8 path"),
            "-C",
            staging.to_str().expect("utf8 path"),
            &stem,
        ])
        .status()
        .expect("run tar -czf");
    assert!(tar_status.success(), "tar -czf failed");

    let sha_out = Command::new("sh")
        .args([
            "-ec",
            "if command -v sha256sum >/dev/null 2>&1; then sha256sum \"$1\"; else shasum -a 256 \"$1\"; fi",
            "sh",
            &archive_name,
        ])
        .current_dir(release_dir)
        .output()
        .expect("compute archive sha256");
    assert!(
        sha_out.status.success(),
        "sha256 computation failed: {}",
        String::from_utf8_lossy(&sha_out.stderr)
    );
    let line = String::from_utf8(sha_out.stdout).expect("utf8 sha256 line");
    let digest = line.split_whitespace().next().expect("sha256 hex digest");
    fs::write(
        release_dir.join("SHA256SUMS"),
        format!("{digest}  {archive_name}\n"),
    )
    .expect("write SHA256SUMS");
}

#[cfg(unix)]
struct WalkEnv<'a> {
    work_dir: &'a Path,
    fake_home: &'a Path,
    path_env: &'a str,
    cargo_home: &'a Path,
    rustup_home: &'a Path,
    umbel_version: &'a str,
}

#[cfg(unix)]
fn run_shell_block(page: &str, block_line: usize, script: &str, env: &WalkEnv<'_>) -> String {
    let output = Command::new("sh")
        .args(["-eu", "-c", script])
        .current_dir(env.work_dir)
        .env("HOME", env.fake_home)
        .env("PATH", env.path_env)
        .env("CARGO_HOME", env.cargo_home)
        .env("RUSTUP_HOME", env.rustup_home)
        .env("UMBEL_VERSION", env.umbel_version)
        .env("CARGO_PROFILE_DEV_DEBUG", "line-tables-only")
        .env("CARGO_INCREMENTAL", "0")
        .env_remove("CARGO_TARGET_DIR")
        .env_remove("UMBEL_WORKSPACE")
        .output()
        .unwrap_or_else(|e| panic!("{page}:{block_line}: failed to spawn sh: {e}"));

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(
        output.status.success(),
        "{page}:{block_line}: command block exited with {}\n--- script ---\n{script}\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}",
        output.status
    );
    stdout
}

#[cfg(unix)]
#[test]
fn walk_all_guides() {
    let root = guides_root();
    let files = collect_markdown_files(&root);
    let mut pages = Vec::new();
    for (rel, path) in &files {
        let content =
            fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        pages.push(parse_guide_page(rel, &content).unwrap_or_else(|e| panic!("{e}")));
    }
    check_not_run_allowances(&pages).unwrap_or_else(|e| panic!("{e}"));

    let real_home = PathBuf::from(std::env::var("HOME").expect("HOME set"));
    let cargo_home = std::env::var("CARGO_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| real_home.join(".cargo"));
    let rustup_home = std::env::var("RUSTUP_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| real_home.join(".rustup"));
    let parent_path = std::env::var("PATH").unwrap_or_default();

    let networked_release = std::env::var("UMBEL_GUIDE_WALK_RELEASE")
        .ok()
        .filter(|s| !s.trim().is_empty());

    let umbel_dir = umbel_root();
    let offline_assets = if networked_release.is_none() {
        let first_party_bin = PathBuf::from(env!("CARGO_BIN_EXE_umbel-first-party"));
        let hook_bin = resolve_hook_binary(&first_party_bin);
        let version = env!("CARGO_PKG_VERSION").to_owned();
        let release_tmp = tempfile::tempdir().expect("create offline release tempdir");
        pack_offline_release(release_tmp.path(), &version, &first_party_bin, &hook_bin);
        Some((release_tmp, version, first_party_bin, hook_bin))
    } else {
        None
    };

    let umbel_version = match (&networked_release, &offline_assets) {
        (Some(tag), _) => tag.strip_prefix("umbel-v").unwrap_or(tag).to_owned(),
        (None, Some((_, version, _, _))) => version.clone(),
        (None, None) => unreachable!(),
    };

    // In networked mode, install once from `install.md` so pages without an install block reuse
    // the downloaded release binaries.
    let shared_net_home = if networked_release.is_some() {
        Some(tempfile::tempdir().expect("networked home tempdir"))
    } else {
        None
    };

    // Ensure `install.md` runs before pages that expect the binaries on PATH in networked mode.
    pages.sort_by(|a, b| {
        let rank = |p: &str| match p {
            "install.md" => 0,
            "quickstart.md" => 1,
            _ => 2,
        };
        rank(&a.rel_path)
            .cmp(&rank(&b.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });

    for page in &pages {
        let runnable: Vec<&CommandBlock> = page
            .blocks
            .iter()
            .filter(|b| !matches!(b.kind, BlockKind::NotRun(_)))
            .collect();
        if runnable.is_empty() {
            continue;
        }
        eprintln!("[guide-walk] walking {}", page.rel_path);

        let scratch = tempfile::tempdir().expect("page scratch dir");
        let work_dir = scratch.path().join("work");
        fs::create_dir_all(&work_dir).expect("create work dir");

        let has_install = runnable.iter().any(|b| b.kind == BlockKind::Install);
        let fake_home = if let Some(ref shared) = shared_net_home {
            if has_install && page.rel_path != "install.md" {
                let h = scratch.path().join("home");
                fs::create_dir_all(&h).expect("create page home");
                h
            } else {
                shared.path().to_path_buf()
            }
        } else {
            let h = scratch.path().join("home");
            fs::create_dir_all(&h).expect("create page home");
            if !has_install && let Some((_, _, ref fp, ref hk)) = offline_assets {
                let bin_dir = h.join(".local").join("bin");
                fs::create_dir_all(&bin_dir).expect("create .local/bin");
                fs::copy(fp, bin_dir.join("umbel-first-party")).expect("copy umbel-first-party");
                fs::copy(hk, bin_dir.join("umbel-hook")).expect("copy umbel-hook");
            }
            h
        };

        let local_bin = fake_home.join(".local").join("bin");
        let path_env = format!("{}:{parent_path}", local_bin.display());

        for block in runnable {
            let script = match (&block.kind, &offline_assets) {
                (BlockKind::Install, Some((release_tmp, _, _, _))) => {
                    rewrite_offline_install_script(&block.body, release_tmp.path())
                }
                (BlockKind::Run, Some(_)) => rewrite_offline_run_script(&block.body, &umbel_dir),
                (BlockKind::Install | BlockKind::Run, None) => block.body.clone(),
                (BlockKind::NotRun(_), _) => continue,
            };

            let env = WalkEnv {
                work_dir: &work_dir,
                fake_home: &fake_home,
                path_env: &path_env,
                cargo_home: &cargo_home,
                rustup_home: &rustup_home,
                umbel_version: &umbel_version,
            };
            let stdout = run_shell_block(&page.rel_path, block.line, &script, &env);

            if let Some((expect_line, ref expected)) = block.expect_json {
                let actual = parse_last_json_value(&stdout)
                    .unwrap_or_else(|e| panic!("{}:{expect_line}: {e}", page.rel_path));
                check_json_subset(&actual, expected, "$").unwrap_or_else(|e| {
                    panic!(
                        "{}:{expect_line}: guide output expectation failed: {e}\n--- actual stdout ---\n{stdout}",
                        page.rel_path
                    )
                });
            }
        }
    }
}
