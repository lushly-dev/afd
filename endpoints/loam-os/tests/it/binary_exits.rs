//! `loam-os` exits through `umbel::cli::run_process` (#4624), the runtime and bounded teardown
//! every Umbel binary exits through (`run_main`'s, #4616): never a runtime of its own whose
//! `std::process::exit` runs `atexit` destructors while that runtime is still up. Umbel's own scan
//! (`endpoints/umbel/tests/it/binary_exits.rs`) covers its workspace, not this one.
use std::path::Path;

#[test]
fn loam_os_exits_through_umbels_teardown() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    // One binary, `src/main.rs`: another would need a scan of its own here.
    assert!(
        !src.join("bin").exists(),
        "a binary under src/bin is not scanned: add it to this test"
    );
    // Code only: a comment that names a runtime or an exit neither fails nor passes it.
    let code: String = std::fs::read_to_string(src.join("main.rs"))
        .unwrap()
        .lines()
        .map(|line| line.split("//").next().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        code.contains("run_process("),
        "loam-os's main must run under umbel::cli::run_process"
    );
    let own = [
        "tokio::main",
        "runtime::Builder",
        "Runtime::new",
        "exit(",
        "block_on(",
    ];
    let found: Vec<_> = own
        .iter()
        .filter(|needle| code.contains(**needle))
        .collect();
    assert!(
        found.is_empty(),
        "loam-os's main must leave the runtime and the exit to umbel::cli::run_process: {found:?}"
    );
}
