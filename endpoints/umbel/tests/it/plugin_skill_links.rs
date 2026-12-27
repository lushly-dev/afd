//! Loading, `plugin-check` and the doctor answer alike for a plugin's own skill that holds a link
//! (#6040): one that stays inside the plugin is read under the same limits, and one that leaves it
//! is refused with the same code.
use std::fs;
use std::path::{Path, PathBuf};

use crate::support;
use umbel::HostBuilder;
use umbel::doctor::{self, CheckStatus};
use umbel::plugins::{MAX_FOLDER_DEPTH, MAX_SKILL_BYTES, MAX_SKILL_FILES};

const GOOD_SKILL: &str =
    "---\nname: style-guide\ndescription: When to follow the house style.\n---\n\n# Style\n";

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

/// A workspace that enables the pack plugin `style`, and the plugin's directory. Its skill
/// `style-guide` is still to be written at `skills/style-guide`.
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
        "manifest_version = 9\nprotocol = 1\n[plugin]\nid = \"style\"\ntitle = \"Style\"\nversion = \"1.0.0\"\ndescription = \"d\"\nkind = \"pack\"\n[[skills]]\nname = \"style-guide\"\npath = \"skills/style-guide\"\n",
    );
    (dir, plugin)
}

/// What each of the three says of the plugin: nothing, or its refusal.
struct Answers {
    /// `plugin-check`'s `skills` check, as `<status>: <message>`.
    skills: String,
    /// `plugin-check`'s `boot`, as `<status>: <message>`.
    boot: String,
    load: Option<String>,
    check: Option<String>,
    doctor_sources: Option<String>,
    doctor_skills: Option<String>,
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
    let skills_check = checks.iter().find(|check| check["id"] == "skills").unwrap();
    let boot = checks.iter().find(|check| check["id"] == "boot").unwrap();
    let failed: Vec<String> = checks
        .iter()
        .filter(|check| check["status"] == "fail")
        .map(|check| format!("{}: {}", check["id"], check["message"]))
        .collect();
    assert_eq!(success, failed.is_empty(), "{json}");
    let report = doctor::run(root);
    let sources = report
        .checks
        .iter()
        .find(|check| check.id == "plugins.sources")
        .unwrap();
    let skills = report
        .checks
        .iter()
        .find(|check| check.id == "plugins.skills")
        .unwrap();
    // Not a pass for want of a plugin to look at when the manifest itself loaded.
    if sources.status == CheckStatus::Pass {
        assert!(
            skills.status != CheckStatus::Pass || skills.message.starts_with("1 skill"),
            "{}",
            skills.message
        );
    }
    Answers {
        skills: format!(
            "{}: {}",
            skills_check["status"].as_str().unwrap(),
            skills_check["message"].as_str().unwrap()
        ),
        boot: format!(
            "{}: {}",
            boot["status"].as_str().unwrap(),
            boot["message"].as_str().unwrap()
        ),
        load,
        check: (!failed.is_empty()).then(|| failed.join("; ")),
        doctor_sources: (sources.status != CheckStatus::Pass).then(|| sources.message.clone()),
        doctor_skills: (skills.status != CheckStatus::Pass).then(|| skills.message.clone()),
    }
}

async fn assert_accepted(root: &Path, plugin: &Path) {
    let answers = ask(root, plugin).await;
    assert_eq!(answers.load, None, "loading");
    assert_eq!(answers.check, None, "plugin check");
    assert!(answers.skills.starts_with("pass"), "{}", answers.skills);
    assert!(answers.boot.starts_with("pass"), "{}", answers.boot);
    assert_eq!(answers.doctor_sources, None, "doctor sources");
    assert_eq!(answers.doctor_skills, None, "doctor skills");
}

#[tokio::test]
async fn a_skill_that_links_to_a_folder_of_its_plugin_is_accepted_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    write(&plugin, "shared/notes.md", "plain");
    link(
        &plugin.join("shared"),
        &plugin.join("skills/style-guide/refs"),
    );
    assert_accepted(dir.path(), &plugin).await;
}

#[tokio::test]
async fn a_skill_folder_that_is_itself_a_link_is_accepted_by_all_three() {
    let (dir, plugin) = workspace();
    // Target folder name differs from the skill name; all three still use the manifest's name.
    write(&plugin, "shared/guide/SKILL.md", GOOD_SKILL);
    write(&plugin, "shared/guide/references/extra.md", "plain");
    fs::create_dir_all(plugin.join("skills")).unwrap();
    link(
        &plugin.join("shared/guide"),
        &plugin.join("skills/style-guide"),
    );
    assert_accepted(dir.path(), &plugin).await;
}

/// `boot` copies a linked skill's files so the booted host validates them rather than failing
/// with a missing `SKILL.md` manifest error or silently skipping the skill.
#[tokio::test]
async fn a_linked_skill_with_invalid_frontmatter_is_refused_by_the_booted_host_too() {
    let (dir, plugin) = workspace();
    write(
        &plugin,
        "shared/guide/SKILL.md",
        "---\nname: style-guide\n---\n",
    );
    fs::create_dir_all(plugin.join("skills")).unwrap();
    link(
        &plugin.join("shared/guide"),
        &plugin.join("skills/style-guide"),
    );
    let answers = ask(dir.path(), &plugin).await;
    assert!(
        answers.boot.starts_with("fail: SKILL_INVALID"),
        "{}",
        answers.boot
    );
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted it"));
        assert!(refusal.contains("SKILL_INVALID"), "{who}: {refusal}");
    }
}

#[tokio::test]
async fn a_skill_with_a_link_that_leaves_its_plugin_is_refused_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    // In the workspace, but not in the plugin.
    write(dir.path(), "outside/secret.txt", "x");
    link(
        &dir.path().join("outside"),
        &plugin.join("skills/style-guide/refs"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted it"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("leaves the plugin root"),
            "{who}: {refusal}"
        );
    }
}

#[tokio::test]
async fn a_skill_folder_that_leaves_its_plugin_is_refused_with_manifest_invalid_by_all_three() {
    let (dir, plugin) = workspace();
    write(dir.path(), "outside/style-guide/SKILL.md", GOOD_SKILL);
    fs::create_dir_all(plugin.join("skills")).unwrap();
    link(
        &dir.path().join("outside/style-guide"),
        &plugin.join("skills/style-guide"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_sources),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted it"));
        assert!(
            refusal.contains("PLUGIN_MANIFEST_INVALID"),
            "{who}: {refusal}"
        );
    }
}

#[tokio::test]
async fn a_linked_skill_folder_containing_an_escaping_link_is_refused_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "shared/guide/SKILL.md", GOOD_SKILL);
    write(dir.path(), "outside/secret.txt", "x");
    link(
        &dir.path().join("outside"),
        &plugin.join("shared/guide/refs"),
    );
    fs::create_dir_all(plugin.join("skills")).unwrap();
    link(
        &plugin.join("shared/guide"),
        &plugin.join("skills/style-guide"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted it"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("leaves the plugin root"),
            "{who}: {refusal}"
        );
    }
}

/// Loading refuses a `SKILL.md` linked outside the skill folder because `DirFiles::list` does not
/// list files resolved outside the skill directory; check and doctor agree, and `boot` refuses it.
/// File links need a privilege on Windows.
#[cfg(unix)]
#[tokio::test]
async fn a_skill_md_that_links_outside_the_skill_folder_is_refused_by_all_three() {
    let (dir, plugin) = workspace();
    write(&plugin, "shared/SKILL.md", GOOD_SKILL);
    fs::create_dir_all(plugin.join("skills/style-guide")).unwrap();
    std::os::unix::fs::symlink(
        plugin.join("shared/SKILL.md"),
        plugin.join("skills/style-guide/SKILL.md"),
    )
    .unwrap();
    let answers = ask(dir.path(), &plugin).await;
    assert!(answers.boot.starts_with("fail:"), "{}", answers.boot);
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted it"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("has no SKILL.md"),
            "{who}: {refusal}"
        );
    }
}

#[tokio::test]
async fn read_limits_apply_to_linked_folders_in_a_skill() {
    // 1. File count limit (512 files): SKILL.md + 512 linked files = 513.
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    for index in 0..MAX_SKILL_FILES {
        write(&plugin, &format!("shared/{index}.md"), "x");
    }
    link(
        &plugin.join("shared"),
        &plugin.join("skills/style-guide/refs"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted >512 files"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("more than 512 files"),
            "{who}: {refusal}"
        );
    }

    // 2. Byte limit (16 MiB): SKILL.md + a linked 16 MiB file exceeds MAX_SKILL_BYTES.
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    fs::create_dir_all(plugin.join("shared")).unwrap();
    let large = fs::File::create(plugin.join("shared/large.bin")).unwrap();
    large.set_len(MAX_SKILL_BYTES).unwrap();
    drop(large);
    link(
        &plugin.join("shared"),
        &plugin.join("skills/style-guide/refs"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted >16 MiB"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("bytes"),
            "{who}: {refusal}"
        );
    }

    // 3. Depth limit (32 deep, counted through links): `refs` is depth 1, plus 32 nested folders.
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    let mut deep = plugin.join("shared");
    for level in 0..MAX_FOLDER_DEPTH {
        deep = deep.join(format!("d{level}"));
    }
    fs::create_dir_all(&deep).unwrap();
    link(
        &plugin.join("shared"),
        &plugin.join("skills/style-guide/refs"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted >32 deep"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("32 deep"),
            "{who}: {refusal}"
        );
    }

    // 4. Loop through a linked folder inside the plugin.
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    fs::create_dir_all(plugin.join("shared")).unwrap();
    link(
        &plugin.join("shared"),
        &plugin.join("skills/style-guide/refs"),
    );
    link(
        &plugin.join("skills/style-guide"),
        &plugin.join("shared/back"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted a loop"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("links back"),
            "{who}: {refusal}"
        );
    }

    // 5. Folder count limit (512 folders): `refs` + 512 empty folders under `shared` = 513.
    let (dir, plugin) = workspace();
    write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
    for index in 0..MAX_SKILL_FILES {
        fs::create_dir_all(plugin.join(format!("shared/f{index}"))).unwrap();
    }
    link(
        &plugin.join("shared"),
        &plugin.join("skills/style-guide/refs"),
    );
    let answers = ask(dir.path(), &plugin).await;
    for (who, refusal) in [
        ("loading", answers.load),
        ("plugin check", answers.check),
        ("doctor", answers.doctor_skills),
    ] {
        let refusal = refusal.unwrap_or_else(|| panic!("{who} accepted >512 folders"));
        assert!(
            refusal.contains("SKILL_INVALID") && refusal.contains("more than 512 folders"),
            "{who}: {refusal}"
        );
    }
}

/// Two instances of the same plugin id from distinct directories: an escaping link in the second
/// directory must still be refused by both loading and `workspace doctor`.
#[test]
fn a_second_source_of_the_same_plugin_with_an_escaping_skill_link_is_refused_by_doctor() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "umbel.toml",
        "config_version = 10\n[plugins]\nenabled = [\"a\", \"b\"]\n[plugins.a]\nsource = \"plugins/one\"\n[plugins.b]\nsource = \"plugins/two\"\n",
    );
    let manifest = "manifest_version = 9\nprotocol = 1\n[plugin]\nid = \"style\"\ntitle = \"Style\"\nversion = \"1.0.0\"\ndescription = \"d\"\nkind = \"pack\"\n[[skills]]\nname = \"style-guide\"\npath = \"skills/style-guide\"\n";
    let one = dir.path().join("plugins/one");
    let two = dir.path().join("plugins/two");
    write(&one, "umbel-plugin.toml", manifest);
    write(&one, "skills/style-guide/SKILL.md", GOOD_SKILL);
    write(&two, "umbel-plugin.toml", manifest);
    write(&two, "skills/style-guide/SKILL.md", GOOD_SKILL);
    write(dir.path(), "outside/secret.txt", "x");
    link(
        &dir.path().join("outside"),
        &two.join("skills/style-guide/refs"),
    );

    let load_err = HostBuilder::open(dir.path()).unwrap().seal().err().unwrap();
    assert_eq!(load_err.code(), "SKILL_INVALID", "{load_err}");
    assert!(
        load_err.message().contains("leaves the plugin root"),
        "{load_err}"
    );

    let report = doctor::run(dir.path());
    let skills = report
        .checks
        .iter()
        .find(|check| check.id == "plugins.skills")
        .unwrap();
    assert_eq!(skills.status, CheckStatus::Fail, "{}", skills.message);
    assert!(
        skills.message.contains("SKILL_INVALID")
            && skills.message.contains("leaves the plugin root"),
        "{}",
        skills.message
    );
}

#[tokio::test]
async fn linked_config_schema_is_available_at_boot_only_inside_the_plugin() {
    for outside in [true, false] {
        let (dir, plugin) = workspace();
        write(&plugin, "skills/style-guide/SKILL.md", GOOD_SKILL);
        let manifest = plugin.join("umbel-plugin.toml");
        let text = fs::read_to_string(&manifest).unwrap();
        fs::write(
            manifest,
            format!("{text}\n[config]\nschema = \"schemas/config.json\"\n"),
        )
        .unwrap();
        let source = if outside { dir.path() } else { &plugin };
        write(
            source,
            "shared/config.json",
            r#"{"type":"object","additionalProperties":false}"#,
        );
        link(&source.join("shared"), &plugin.join("schemas"));
        if !outside {
            assert_accepted(dir.path(), &plugin).await;
            continue;
        }
        let answers = ask(dir.path(), &plugin).await;
        for refusal in [answers.load, answers.check, answers.doctor_sources] {
            let refusal = refusal.expect("accepted an external schema");
            assert!(
                refusal.contains("PLUGIN_MANIFEST_INVALID")
                    && refusal.contains("leaves the plugin root"),
                "{refusal}"
            );
        }
        assert!(answers.boot.starts_with("skip"), "{}", answers.boot);
    }
}
