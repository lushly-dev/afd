//! Every Umbel binary exits through `umbel::cli::run_main` (#4616): the one place that shuts the
//! runtime down, waits for the PostgreSQL runtimes and finalizes PKCS#11 before
//! `std::process::exit` runs SoftHSM's and OpenSSL's `atexit` destructors. #3810 fixed that
//! teardown in `umbel` alone; `umbel-first-party` kept its own `#[tokio::main]` and
//! `std::process::exit`, and aborted with a double free after a successful command.
use std::path::{Path, PathBuf};

/// The binaries' sources: each `src/main.rs` and `src/bin/*.rs` in the Umbel workspace.
fn binary_sources(dir: &Path, found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if !matches!(name.as_str(), "target" | "node_modules" | ".git" | "tests") {
                binary_sources(&path, found);
            }
        } else if name.ends_with(".rs") {
            let parent = path.parent().unwrap();
            let in_src = parent.file_name().is_some_and(|n| n == "src") && name == "main.rs";
            let under_src_bin = |dir: &Path| {
                dir.file_name().is_some_and(|n| n == "bin")
                    && dir
                        .parent()
                        .and_then(Path::file_name)
                        .is_some_and(|n| n == "src")
            };
            // `src/bin/<name>.rs`, and Cargo's other layout, `src/bin/<name>/main.rs`.
            let in_bin = under_src_bin(parent)
                || (name == "main.rs" && parent.parent().is_some_and(under_src_bin));
            if in_src || in_bin {
                found.push(path);
            }
        }
    }
}

#[test]
fn every_command_line_binary_exits_through_run_main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut sources = Vec::new();
    binary_sources(root, &mut sources);
    // Built from pieces so this file never matches its own needles.
    let cli_path = concat!("umbel", "::cli");
    let cli_group = concat!("umbel", "::{");
    let shared_exit = concat!("run_", "main(");
    let own_runtime = concat!("tokio", "::main");
    let own_exit = concat!("process", "::exit");
    let mut checked = Vec::new();
    let mut wrong = Vec::new();
    for path in &sources {
        // Code only: a comment that names a runtime or an exit neither fails nor passes a binary.
        let text: String = std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(|line| line.split("//").next().unwrap_or_default())
            .collect::<Vec<_>>()
            .join("\n");
        // `umbel::cli` in any form: a path, `use umbel::cli;`, or a group such as
        // `use umbel::{cli::run, HostBuilder};`.
        let uses_cli =
            text.contains(cli_path) || (text.contains(cli_group) && text.contains("cli::"));
        if !uses_cli {
            continue;
        }
        // Forward slashes on every platform, so the list below matches on Windows too.
        let shown = path
            .strip_prefix(root)
            .unwrap()
            .components()
            .map(|part| part.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        if !text.contains(shared_exit) || text.contains(own_runtime) || text.contains(own_exit) {
            wrong.push(shown.clone());
        }
        checked.push(shown);
    }
    // Exactly the command-line binaries this guards: a scan that finds none proves nothing, and a
    // new binary joins the list on purpose.
    checked.sort();
    let mut expected = vec![
        "bins/todo/src/main.rs",
        "first-party/src/bin/umbel-knowledge.rs",
        "first-party/src/bin/umbel-memory.rs",
        "first-party/src/main.rs",
        "src/main.rs",
    ];
    expected.sort_unstable();
    assert_eq!(checked, expected, "the command-line binaries scanned");
    assert!(
        wrong.is_empty(),
        "these binaries must call umbel::cli::run_main from a plain fn main, with no runtime or exit of their own: {wrong:?}"
    );
}
