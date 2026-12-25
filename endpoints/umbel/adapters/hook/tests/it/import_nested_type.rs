//! `umbel-hook import claude-code` on a memory file whose type sits under `metadata`, the form
//! Claude Code writes now.
use crate::support::{Fx, command_of};

/// The class an import gives a memory file that opens with `front`.
fn class_of(front: &str) -> String {
    let fx = Fx::new();
    let dir = fx.dir.path().join("memory");
    std::fs::create_dir_all(&dir).unwrap();
    let text = format!("---\nname: run-tests\n{front}---\n\nRun the suite before a commit.\n");
    std::fs::write(dir.join("run-tests.md"), text).unwrap();
    let args = ["import", "claude-code", dir.to_str().unwrap()];
    let ran = fx.run_with(&fx.environment(), &args, b"");
    assert_eq!(ran.code, 0, "{}", ran.stderr);
    let import = fx
        .calls()
        .into_iter()
        .find(|call| command_of(call) == "memory-import")
        .unwrap();
    import["input"]["entries"][0]["class"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn feedback_at_the_top_level_is_procedural() {
    assert_eq!(class_of("type: feedback\n"), "procedural");
}

#[test]
fn feedback_under_metadata_is_procedural() {
    assert_eq!(
        class_of("metadata:\n  type: feedback\n"),
        "procedural",
        "the type under metadata is ignored"
    );
}
