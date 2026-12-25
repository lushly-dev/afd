//! A pack whose directories loop back on themselves is refused, not walked for ever.

use std::fs;
use std::path::Path;

use umbel::plugins::{DirFiles, PluginFiles, check_pack, check_skill};

fn pack(root: &Path) {
    fs::create_dir_all(root.join("data")).unwrap();
    fs::write(
        root.join("pack.toml"),
        "pack_version = 1\nid = \"voice\"\nplugin = \"style\"\nversion = \"1.0.0\"\ntitle = \"Voice\"\ndescription = \"How to write\"\n",
    )
    .unwrap();
    fs::write(root.join("data/words.txt"), "plain\n").unwrap();
}

/// A directory link that needs no privilege on either system.
fn link(target: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
    #[cfg(windows)]
    {
        let done = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(at)
            .arg(target)
            .output()
            .unwrap();
        assert!(done.status.success(), "mklink failed: {done:?}");
    }
}

#[test]
fn a_pack_without_a_loop_is_read() {
    let dir = tempfile::tempdir().unwrap();
    pack(dir.path());
    let report = check_pack(dir.path(), "voice", "style").unwrap();
    assert_eq!(report.files, 2);
}

/// Checks the pack at `LOOPING_PACK`; does nothing without it. The test below runs it in a process
/// of its own, since a stack overflow ends the process it happens in.
#[test]
fn check_the_pack_named_by_the_environment() {
    let Some(dir) = std::env::var_os("LOOPING_PACK") else {
        return;
    };
    let refused = check_pack(Path::new(&dir), "voice", "style");
    assert!(refused.is_err(), "a looping pack was accepted: {refused:?}");
}

#[test]
fn a_pack_whose_directory_links_to_its_root_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    pack(dir.path());
    link(dir.path(), &dir.path().join("data").join("loop"));
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "plugin_directory_loop::check_the_pack_named_by_the_environment",
        ])
        .env("LOOPING_PACK", dir.path())
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&child.stderr);
    assert!(
        child.status.success(),
        "checking a looping pack did not refuse it; stack overflow: {}",
        said.contains("overflowed its stack")
    );
    // A wrong name would run no test and still succeed.
    let ran = String::from_utf8_lossy(&child.stdout);
    assert!(ran.contains("1 passed"), "{ran}");
}

#[test]
fn the_refusal_names_the_link() {
    let dir = tempfile::tempdir().unwrap();
    pack(dir.path());
    link(dir.path(), &dir.path().join("data").join("loop"));
    let refused = check_pack(dir.path(), "voice", "style").unwrap_err();
    assert_eq!(refused.code(), "PACK_INVALID");
    let named = Path::new("data").join("loop").display().to_string();
    assert!(refused.message().contains(&named), "{refused}");
}

/// A plugin's own pack is read from the plugin's root, so the link can lead above the pack.
#[test]
fn a_link_to_a_folder_above_the_pack_is_the_one_named() {
    let dir = tempfile::tempdir().unwrap();
    let voice = dir.path().join("packs").join("voice");
    pack(&voice);
    link(dir.path(), &voice.join("data").join("up"));
    let files = DirFiles::new(dir.path()).unwrap();
    for refused in [
        files.list("packs/voice").unwrap_err(),
        files.tree("packs/voice").unwrap_err(),
    ] {
        let named = Path::new("data").join("up").display().to_string();
        assert!(refused.contains(&named), "{refused}");
    }
}

#[test]
fn a_skill_whose_directory_links_to_its_root_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let skill = dir.path().join("style-guide");
    fs::create_dir_all(&skill).unwrap();
    fs::write(
        skill.join("SKILL.md"),
        "---\nname: style-guide\ndescription: How to write\n---\n\nWrite.\n",
    )
    .unwrap();
    assert_eq!(check_skill(&skill).unwrap().files, 1);
    link(&skill, &skill.join("loop"));
    let refused = check_skill(&skill).unwrap_err();
    assert_eq!(refused.code(), "SKILL_INVALID");
}

#[test]
fn two_directories_that_link_to_each_other_are_refused_by_the_list_and_the_totals() {
    let dir = tempfile::tempdir().unwrap();
    let (a, b) = (dir.path().join("a"), dir.path().join("b"));
    fs::create_dir_all(&a).unwrap();
    fs::create_dir_all(&b).unwrap();
    link(&b, &a.join("other"));
    link(&a, &b.join("other"));
    let files = DirFiles::new(dir.path()).unwrap();
    files.list("a").unwrap_err();
    files.tree("a").unwrap_err();
}

#[test]
fn links_that_do_not_loop_are_still_followed() {
    let dir = tempfile::tempdir().unwrap();
    pack(dir.path());
    let data = dir.path().join("data");
    // Twice to one directory: reading it again is not a loop.
    fs::create_dir_all(dir.path().join("reference")).unwrap();
    link(&data, &dir.path().join("reference").join("one"));
    link(&data, &dir.path().join("reference").join("two"));
    let report = check_pack(dir.path(), "voice", "style").unwrap();
    assert_eq!(report.files, 4);
    let files = DirFiles::new(dir.path()).unwrap();
    assert_eq!(files.tree(".").unwrap().0, 4);
}
