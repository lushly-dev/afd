//! Loading, `plugin-check` and the doctor answer alike for a plugin's own pack that holds a link
//! (#5852): one that stays inside the plugin is read, one that leaves it is `PACK_INVALID`.
use std::fs;
use std::path::{Path, PathBuf};

use crate::support;
use umbel::HostBuilder;
use umbel::doctor::{self, CheckStatus};

const PACK_TOML: &str = "pack_version = 1\nid = \"voice\"\nplugin = \"style\"\nversion = \"1.0.0\"\ntitle = \"Voice\"\ndescription = \"d\"\n";

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A directory link that needs no privilege on either system.
fn link(target: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
    #[cfg(windows)]
    {
        // `mklink` reads a `/` in a path as a switch.
        let native = |path: &Path| path.components().collect::<PathBuf>();
        let done = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(native(at))
            .arg(native(target))
            .output()
            .unwrap();
        assert!(done.status.success(), "mklink failed: {done:?}");
    }
}

/// A workspace that enables the pack plugin `style`, and the plugin's directory. Its pack `voice`
/// is still to be written at `packs/voice`.
fn workspace() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "umbel.toml",
        "config_version = 10\n[plugins]\nenabled = [\"style\"]\n",
    );
    let plugin = dir.path().join("plugins").join("style");
    write(
        &plugin,
        "umbel-plugin.toml",
        "manifest_version = 9\nprotocol = 1\n[plugin]\nid = \"style\"\ntitle = \"Style\"\nversion = \"1.0.0\"\ndescription = \"d\"\nkind = \"pack\"\n[[packs]]\nid = \"voice\"\npath = \"packs/voice\"\n",
    );
    (dir, plugin)
}

/// What each of the three says of the plugin: nothing, or its refusal.
struct Answers {
    /// `plugin-check`'s `boot`, as `<status>: <message>`.
    boot: String,
    load: Option<String>,
    check: Option<String>,
    doctor: Option<String>,
}

async fn ask(root: &Path, plugin: &Path) -> Answers {
    let load = HostBuilder::open(root)
        .unwrap()
        .seal()
        .err()
        .map(|error| format!("{}: {}", error.code(), error.message()));
    // From a workspace without the plugin, so its own load has no part in the answer.
    let empty = support::minimal();
    let path = format!("path={}", plugin.display());
    let run = support::cli(empty.path(), &["plugin", "check", &path]).await;
    let json = run.json();
    let success = json["success"] == true;
    let data = if success {
        &json["data"]
    } else {
        &json["error"]["details"]
    };
    let checks = data["checks"].as_array().unwrap();
    let boot = checks.iter().find(|check| check["id"] == "boot").unwrap();
    let failed: Vec<String> = checks
        .iter()
        .filter(|check| check["status"] == "fail")
        .map(|check| format!("{}: {}", check["id"], check["message"]))
        .collect();
    assert_eq!(success, failed.is_empty(), "{json}");
    let report = doctor::run(root);
    let packs = report
        .checks
        .iter()
        .find(|check| check.id == "plugins.packs")
        .unwrap();
    // Not a pass for want of a plugin to look at.
    assert!(
        packs.status != CheckStatus::Pass || packs.message.starts_with("1 pack"),
        "{}",
        packs.message
    );
    Answers {
        boot: format!(
            "{}: {}",
            boot["status"].as_str().unwrap(),
            boot["message"].as_str().unwrap()
        ),
        load,
        check: (!failed.is_empty()).then(|| failed.join("; ")),
        doctor: (packs.status != CheckStatus::Pass).then(|| packs.message.clone()),
    }
}

async fn assert_accepted(root: &Path, plugin: &Path) {
    let answers = ask(root, plugin).await;
    assert_eq!(answers.load, None, "loading");
    assert_eq!(answers.check, None, "plugin check");
    assert!(answers.boot.starts_with("pass"), "{}", answers.boot);
    assert_eq!(answers.doctor, None, "doctor");
}

#[tokio::test]
async fn a_pack_that_links_to_a_folder_of_its_plugin_is_accepted_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "packs/voice/pack.toml", PACK_TOML);
    write(&plugin, "shared/words.txt", "plain");
    link(&plugin.join("shared"), &plugin.join("packs/voice/data"));
    assert_accepted(dir.path(), &plugin).await;
}

#[tokio::test]
async fn a_pack_folder_that_is_itself_a_link_is_accepted_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "shared/voice/pack.toml", PACK_TOML);
    write(&plugin, "shared/voice/data/words.txt", "plain");
    fs::create_dir_all(plugin.join("packs")).unwrap();
    link(&plugin.join("shared/voice"), &plugin.join("packs/voice"));
    assert_accepted(dir.path(), &plugin).await;
}

/// The manifest file as a link; a file link needs a privilege on Windows.
#[cfg(unix)]
#[tokio::test]
async fn a_pack_toml_that_links_into_its_plugin_is_accepted_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "shared/pack.toml", PACK_TOML);
    write(&plugin, "packs/voice/data/words.txt", "plain");
    link(
        &plugin.join("shared/pack.toml"),
        &plugin.join("packs/voice/pack.toml"),
    );
    assert_accepted(dir.path(), &plugin).await;
}

#[tokio::test]
async fn a_pack_with_a_link_that_leaves_its_plugin_is_refused_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "packs/voice/pack.toml", PACK_TOML);
    // In the workspace, but not in the plugin.
    write(dir.path(), "outside/secret.txt", "x");
    link(
        &dir.path().join("outside"),
        &plugin.join("packs/voice/data"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted it"));
        assert!(
            refusal.contains("PACK_INVALID") && refusal.contains("leaves the plugin root"),
            "{who}: {refusal}"
        );
    }
}

/// `boot` copies a pack's files by name; a pack without its `pack.toml` still gets the host's own
/// refusal, not one about the copy.
#[tokio::test]
async fn a_pack_without_a_pack_toml_is_refused_by_the_booted_host_too() {
    let (dir, plugin) = workspace();
    write(&plugin, "packs/voice/data/words.txt", "plain");
    let boot = ask(dir.path(), &plugin).await.boot;
    assert!(boot.starts_with("fail: PACK_INVALID"), "{boot}");
}

fn workspace_with_linked_schema() -> (tempfile::TempDir, PathBuf) {
    let (dir, plugin) = workspace();
    write(&plugin, "packs/voice/pack.toml", PACK_TOML);
    write(
        &plugin,
        "shared/config.json",
        r#"{"type":"object","additionalProperties":false}"#,
    );
    link(&plugin.join("shared"), &plugin.join("packs/voice/schemas"));
    let manifest = plugin.join("umbel-plugin.toml");
    let text = fs::read_to_string(&manifest).unwrap();
    // Windows normally resolves the same folder regardless of case.
    let packs = if cfg!(windows) && plugin.join("PACKS").is_dir() {
        "PACKS"
    } else {
        "packs"
    };
    fs::write(
        &manifest,
        format!("{text}\n[config]\nschema = \"{packs}/voice/schemas/config.json\"\n"),
    )
    .unwrap();
    (dir, plugin)
}

#[tokio::test]
async fn a_schema_link_in_a_pack_does_not_add_a_directory_to_the_pack_at_boot() {
    let (dir, plugin) = workspace_with_linked_schema();
    assert_accepted(dir.path(), &plugin).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_linked_schema_in_a_pack_boots_with_a_read_only_manifest() {
    use std::os::unix::fs::PermissionsExt;

    let (dir, plugin) = workspace_with_linked_schema();
    let manifest = plugin.join("umbel-plugin.toml");
    fs::set_permissions(&manifest, fs::Permissions::from_mode(0o444)).unwrap();
    assert_accepted(dir.path(), &plugin).await;
    assert!(fs::metadata(manifest).unwrap().permissions().readonly());
}
