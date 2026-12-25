//! What reading a pack or skill folder may take in: a loop, too deep a folder or too much of either
//! is refused, and a refusal names paths relative to the folder.

use std::fs;
use std::path::Path;

use umbel::plugins::{
    Asset, AssetFiles, DirFiles, ListLimits, MAX_FOLDER_DEPTH, MAX_PACK_BYTES, MAX_PACK_FILES,
    PluginFiles, check_pack, check_skill,
};

const LIMITS: ListLimits = ListLimits {
    entries: MAX_PACK_FILES,
    bytes: 1024,
};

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
    let refused = files.list("packs/voice", LIMITS).unwrap_err();
    let named = Path::new("data").join("up").display().to_string();
    assert!(refused.contains(&named), "{refused}");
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
fn two_directories_that_link_to_each_other_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (a, b) = (dir.path().join("a"), dir.path().join("b"));
    fs::create_dir_all(&a).unwrap();
    fs::create_dir_all(&b).unwrap();
    link(&b, &a.join("other"));
    link(&a, &b.join("other"));
    let files = DirFiles::new(dir.path()).unwrap();
    // The depth limit would stop it too, later.
    let refused = files.list("a", LIMITS).unwrap_err();
    assert!(refused.contains("links back"), "{refused}");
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
}

/// Folders under `data`, each but the last holding a link to the next.
fn chain(root: &Path, folders: usize) {
    pack(root);
    let at = |index: usize| root.join("data").join(format!("d{index}"));
    for index in 0..folders {
        fs::create_dir_all(at(index)).unwrap();
    }
    for index in 1..folders {
        link(&at(index), &at(index - 1).join("next"));
    }
}

/// Read on a quarter of the smallest stack Umbel reads on, a Windows program's 1 MiB main thread.
#[test]
fn a_folder_is_read_to_the_depth_limit_counted_through_links_and_no_deeper() {
    let dir = tempfile::tempdir().unwrap();
    // `data` is one deep, so its folders start at two.
    let (deepest, deeper) = (dir.path().join("at"), dir.path().join("past"));
    chain(&deepest, MAX_FOLDER_DEPTH - 1);
    chain(&deeper, MAX_FOLDER_DEPTH);
    std::thread::Builder::new()
        .stack_size(256 * 1024)
        .spawn(move || {
            check_pack(&deepest, "voice", "style").unwrap();
            let refused = check_pack(&deeper, "voice", "style").unwrap_err();
            assert_eq!(refused.code(), "PACK_INVALID");
            assert!(refused.message().contains("32 deep"), "{refused}");
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn a_folder_reached_by_several_links_counts_each_time() {
    let dir = tempfile::tempdir().unwrap();
    pack(dir.path());
    let at = |index: usize| dir.path().join("data").join(format!("d{index}"));
    // Far more folders than could be read to the end and counted afterwards.
    let levels = 24;
    for index in 0..levels {
        fs::create_dir_all(at(index)).unwrap();
    }
    for index in 1..levels {
        link(&at(index), &at(index - 1).join("one"));
        link(&at(index), &at(index - 1).join("two"));
    }
    let refused = check_pack(dir.path(), "voice", "style").unwrap_err();
    assert_eq!(refused.code(), "PACK_INVALID");
    assert!(refused.message().contains("folders"), "{refused}");
}

#[test]
fn a_listing_stops_at_its_file_and_byte_limits() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a"), "12345").unwrap();
    fs::write(dir.path().join("b"), "12345").unwrap();
    let files = DirFiles::new(dir.path()).unwrap();
    let list = |entries, bytes| files.list(".", ListLimits { entries, bytes });
    let listing = list(2, 10).unwrap();
    assert_eq!((listing.names.len(), listing.bytes), (2, 10));
    list(1, 10).unwrap_err();
    list(2, 9).unwrap_err();

    // A file a link reaches elsewhere in the plugin is not listed, and counts all the same.
    let inner = dir.path().join("inner");
    fs::create_dir_all(&inner).unwrap();
    fs::create_dir_all(dir.path().join("other")).unwrap();
    fs::write(dir.path().join("other").join("c"), "12345").unwrap();
    link(&dir.path().join("other"), &inner.join("link"));
    let list = |entries, bytes| files.list("inner", ListLimits { entries, bytes });
    assert_eq!(list(1, 5).unwrap().names.len(), 0);
    list(1, 4).unwrap_err();
    fs::write(dir.path().join("other").join("d"), "").unwrap();
    list(1, 5).unwrap_err();
}

#[test]
fn a_refused_link_is_named_relative_to_the_folder() {
    let outside = tempfile::tempdir().unwrap();
    for gone in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        pack(dir.path());
        let target = if gone {
            dir.path().join("gone")
        } else {
            outside.path().to_path_buf()
        };
        fs::create_dir_all(&target).unwrap();
        link(&target, &dir.path().join("data").join("link"));
        if gone {
            fs::remove_dir(&target).unwrap();
        }
        let files = DirFiles::new(dir.path()).unwrap();
        let refused = files.list(".", LIMITS).unwrap_err();
        let named = Path::new("data").join("link").display().to_string();
        assert!(refused.contains(&format!("`{named}`")), "{refused}");
        let name = dir.path().file_name().unwrap().to_str().unwrap();
        assert!(!refused.contains(name), "{refused}");
    }
}

/// Its manifest is not TOML either, so the limit is seen to come first.
#[test]
fn a_pack_past_its_limits_is_refused_before_its_manifest_is_read() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("pack.toml"), "not TOML").unwrap();
    let large = fs::File::create(dir.path().join("large")).unwrap();
    large.set_len(MAX_PACK_BYTES + 1).unwrap();
    let refused = check_pack(dir.path(), "voice", "style").unwrap_err();
    assert!(refused.message().contains("bytes"), "{refused}");
}

/// What `pack_read` could not read is refused when the pack is checked.
#[cfg(unix)]
#[test]
fn an_entry_that_no_call_could_read_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    pack(dir.path());
    let data = dir.path().join("data");
    let _socket = std::os::unix::net::UnixListener::bind(data.join("s")).unwrap();
    let refused = check_pack(dir.path(), "voice", "style").unwrap_err();
    assert!(refused.message().contains("is not a file"), "{refused}");
    fs::remove_file(data.join("s")).unwrap();
    fs::write(data.join("a\\b"), "x").unwrap();
    let refused = check_pack(dir.path(), "voice", "style").unwrap_err();
    assert!(refused.message().contains("separators"), "{refused}");
    fs::remove_file(data.join("a\\b")).unwrap();
    check_pack(dir.path(), "voice", "style").unwrap();
}

/// A read finds the first file of a repeated path, so the listing counts that one each time.
#[test]
fn a_repeated_embedded_path_is_sized_as_it_is_read() {
    static TWICE: &[Asset] = &[
        Asset {
            path: "p/a",
            bytes: b"four",
        },
        Asset {
            path: "p/a",
            bytes: b"",
        },
    ];
    let listing = AssetFiles::new(TWICE).list("p", LIMITS).unwrap();
    assert_eq!(listing.bytes, 8);
}
