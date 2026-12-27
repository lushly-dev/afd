//! #5670, part 1: a plugin whose manifest this Loam can't read is left out alone. The other plugins and the model
//! providers start, nothing of the plugin is changed and its engine never runs. Unsafe saved state still fails closed.
use super::*;
use crate::desktop_state::PendingRevocation;
use crate::service::with_test_service_dir;
use crate::{StartupMode, StartupResult, startup_prepare};

const NEWER_KEY: &str = "a_key_from_a_newer_loam";

/// This platform's own, which startup compares the site with; the golden fixture's is Linux's.
fn profile() -> Profile<'static> {
    Profile {
        sandbox_origin: crate::site::sandbox_origin(),
        mount_keychain: MOUNT_KEYCHAIN,
    }
}

/// Ports currently held by live [`Desktop`] setups in this test process.
static RESERVED_PORTS: std::sync::Mutex<std::collections::BTreeSet<u16>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

/// Keeps a picked port out of other setups in this process until its [`Desktop`] drops.
struct ReservedPort(u16);

impl ReservedPort {
    fn acquire() -> Self {
        let mut reserved = RESERVED_PORTS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let port = crate::desktop_state::PORTS
            .rev()
            .find(|port| {
                !reserved.contains(port)
                    && std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok()
            })
            .expect("a free port in desktop_state::PORTS");
        reserved.insert(port);
        Self(port)
    }
}

impl Drop for ReservedPort {
    fn drop(&mut self) {
        let mut reserved = RESERVED_PORTS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        reserved.remove(&self.0);
    }
}

/// A desktop with the fixture's plugins (`board` and the engine-backed `mail` among them) and its model providers.
struct Desktop {
    data: tempfile::TempDir,
    services: tempfile::TempDir,
    state: DesktopState,
    _port: ReservedPort,
}

impl Desktop {
    fn new() -> Self {
        let golden = fixture();
        let (data, services) = (crate::test_dir(), crate::test_dir());
        // As an install makes them. Windows refuses a login service in folders that inherit who can read them.
        for owned in [data.path().join("plugins/mail"), entries(&services)] {
            crate::connection::ensure_dir_owner_only(&owned).unwrap();
        }
        let mut state = install(data.path(), &golden);
        // One no engine or other test on this computer listens on, kept until this desktop drops.
        let port = ReservedPort::acquire();
        let engine = state.plugins.iter_mut().find_map(|p| p.engine.as_mut());
        engine.unwrap().port = port.0;
        let desktop = Self {
            data,
            services,
            state,
            _port: port,
        };
        desktop.engine_for_this_platform();
        desktop
    }

    fn engine_port(&self) -> u16 {
        self.state
            .plugins
            .iter()
            .find_map(|p| p.engine.as_ref())
            .unwrap()
            .port
    }

    fn at(&self, path: &str) -> PathBuf {
        under(self.data.path(), path)
    }

    fn bundle(&self, plugin: &str) -> PathBuf {
        self.at(&format!("plugins/{plugin}/{}", bundle_of(plugin)))
    }

    fn manifest(&self, plugin: &str) -> PathBuf {
        self.bundle(plugin).join("plugin-manifest.json")
    }

    fn engine(&self) -> PathBuf {
        let target = crate::plugin_manifest::Target::current().expect("a supported platform");
        let exe = if target.is_windows() { ".exe" } else { "" };
        self.bundle("mail")
            .join("engines")
            .join(target.as_str())
            .join(format!("mail-engine{exe}"))
    }

    /// The fixture's artifact is Linux's; the services are reconciled only for the platform running the test.
    fn engine_for_this_platform(&self) {
        let target = crate::plugin_manifest::Target::current().expect("a supported platform");
        write(&self.engine(), b"\x7fELF");
        let mut text = std::fs::read_to_string(self.manifest("mail")).unwrap();
        text = text.replace("linux-x64", target.as_str());
        if target.is_windows() {
            text = text.replace("/mail-engine\"", "/mail-engine.exe\"");
        }
        std::fs::write(self.manifest("mail"), text).unwrap();
    }

    fn save(&self) {
        commit(self.data.path(), &self.state, &profile(), SHELL_BUILD_ID).unwrap();
    }

    fn start(&self) -> StartupResult {
        with_test_service_dir(&entries(&self.services), || {
            startup_prepare(
                self.data.path(),
                &profile(),
                SHELL_BUILD_ID,
                Box::new(|_| None),
            )
        })
    }

    /// Writes `bytes` as `plugin`'s manifest and answers with what was there.
    fn swap(&self, plugin: &str, bytes: &[u8]) -> Vec<u8> {
        let was = std::fs::read(self.manifest(plugin)).unwrap();
        std::fs::write(self.manifest(plugin), bytes).unwrap();
        was
    }

    /// `plugin`'s manifest with a key this Loam does not know; answers with the readable one.
    fn make_newer(&self, plugin: &str) -> Vec<u8> {
        let text = std::fs::read_to_string(self.manifest(plugin)).unwrap();
        self.swap(
            plugin,
            text.replacen('{', &format!("{{\"{NEWER_KEY}\": 1,"), 1)
                .as_bytes(),
        )
    }

    fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.at(path)).unwrap()
    }

    fn deployed(&self) -> Json {
        Json::parse(self.read("site/deployment.json").as_bytes()).unwrap()
    }

    fn instances(&self) -> Vec<String> {
        let deployed = self.deployed();
        let Some(Json::Arr(apps)) = deployed.get("apps") else {
            panic!("the projection's apps")
        };
        apps.iter()
            .map(|app| text(app.get("instance").unwrap()).to_owned())
            .collect()
    }

    fn login_entries(&self) -> usize {
        std::fs::read_dir(entries(&self.services)).unwrap().count()
    }
}

/// Where this test's login entries are written.
fn entries(services: &tempfile::TempDir) -> PathBuf {
    services.path().join("entries")
}

/// Windows lets an account make a symbolic link only with Developer Mode or the privilege for it.
fn can_make_links() -> bool {
    #[cfg(windows)]
    {
        const ERROR_PRIVILEGE_NOT_HELD: i32 = 1314;
        let dir = crate::test_dir();
        let made = std::os::windows::fs::symlink_file("nowhere", dir.path().join("link"));
        if let Err(error) = made {
            assert_eq!(error.raw_os_error(), Some(ERROR_PRIVILEGE_NOT_HELD));
            return false;
        }
    }
    true
}

fn tree(root: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(at) = pending.pop() {
        for entry in std::fs::read_dir(at).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else {
                out.insert(path.clone(), std::fs::read(&path).unwrap());
            }
        }
    }
    out
}

#[test]
fn an_unreadable_manifest_leaves_out_its_plugin_alone_and_changes_nothing_of_it() {
    for unreadable in ["a newer key", "not JSON"] {
        let desktop = Desktop::new();
        desktop.save();
        assert_eq!(desktop.start().mode, StartupMode::Managed);
        let everything = desktop.instances();
        let others: Vec<String> = everything
            .iter()
            .filter(|instance| !["mail", "mailapp"].contains(&instance.as_str()))
            .cloned()
            .collect();
        assert!(!others.is_empty() && others.len() < everything.len());
        let models = desktop.read("models.json");

        let readable = match unreadable {
            "not JSON" => desktop.swap("mail", b"{"),
            _ => desktop.make_newer("mail"),
        };
        let (state, bundle) = (
            desktop.read(crate::desktop_state::FILE),
            tree(&desktop.bundle("mail")),
        );
        // Every start until it can be read again, not only the first.
        for _ in 0..2 {
            let left_out = desktop.start();
            assert_eq!(left_out.mode, StartupMode::Managed, "{unreadable}");
            assert!(
                left_out.mounts.unwrap().is_empty(),
                "the engine is not mounted"
            );
            assert!(!left_out.models.unwrap().is_empty());
            assert_eq!(desktop.instances(), others, "{unreadable}");
            assert_eq!(desktop.read("models.json"), models);
            assert_eq!(
                desktop
                    .deployed()
                    .get("host")
                    .unwrap()
                    .get("unreadable_plugins"),
                Some(&Json::Arr(vec![Json::str("mail")])),
                "the kernel is told, so it takes no app of it as removed"
            );
            assert_eq!(desktop.read(crate::desktop_state::FILE), state);
            assert_eq!(tree(&desktop.bundle("mail")), bundle);
        }

        desktop.swap("mail", &readable);
        let back = desktop.start();
        assert_eq!(back.mode, StartupMode::Managed);
        assert_eq!(back.mounts.unwrap().len(), 1);
        assert_eq!(desktop.instances(), everything);
        assert_eq!(
            desktop
                .deployed()
                .get("host")
                .unwrap()
                .get("unreadable_plugins"),
            None
        );
    }
}

#[test]
fn unsafe_or_damaged_saved_state_still_fails_closed_beside_an_unreadable_manifest() {
    type Damage = fn(&Desktop);
    const LINKED: &str = "a plugin's manifest is a link";
    let cases: [(&str, Damage); 10] = [
        ("the state is not JSON", |desktop| {
            crate::connection::write_owner_only(&desktop.at(crate::desktop_state::FILE), b"{")
                .unwrap();
        }),
        ("the state has a key it may not", |desktop| {
            let text = desktop.read(crate::desktop_state::FILE);
            crate::connection::write_owner_only(
                &desktop.at(crate::desktop_state::FILE),
                text.replacen('{', "{\"other\": 1,", 1).as_bytes(),
            )
            .unwrap();
        }),
        ("a plugin's manifest is missing", |desktop| {
            std::fs::remove_file(desktop.manifest("board")).unwrap();
        }),
        ("a plugin's manifest is a folder", |desktop| {
            std::fs::remove_file(desktop.manifest("board")).unwrap();
            std::fs::create_dir(desktop.manifest("board")).unwrap();
        }),
        ("a plugin's manifest is too large", |desktop| {
            std::fs::write(desktop.manifest("board"), vec![b' '; MANIFEST_MAX + 1]).unwrap();
        }),
        ("a plugin's bundle is missing", |desktop| {
            std::fs::remove_dir_all(desktop.bundle("board")).unwrap();
        }),
        ("a readable manifest names another plugin", |desktop| {
            let text = std::fs::read_to_string(desktop.manifest("board")).unwrap();
            std::fs::write(
                desktop.manifest("board"),
                text.replacen("\"id\": \"board\"", "\"id\": \"other\"", 1),
            )
            .unwrap();
        }),
        ("a readable manifest's app is damaged", |desktop| {
            std::fs::write(
                desktop.bundle("board").join("apps/board/app-manifest.json"),
                b"{",
            )
            .unwrap();
        }),
        (LINKED, |desktop| {
            let elsewhere = desktop.at("elsewhere.json");
            std::fs::rename(desktop.manifest("board"), &elsewhere).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&elsewhere, desktop.manifest("board")).unwrap();
            #[cfg(windows)]
            std::os::windows::fs::symlink_file(&elsewhere, desktop.manifest("board")).unwrap();
        }),
        ("others can read the state", |desktop| {
            let state = desktop.at(crate::desktop_state::FILE);
            #[cfg(unix)]
            std::fs::set_permissions(&state, std::os::unix::fs::PermissionsExt::from_mode(0o644))
                .unwrap();
            #[cfg(windows)]
            {
                let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
                let granted = std::process::Command::new(system.join("System32/icacls.exe"))
                    .arg(&state)
                    .args(["/grant", "*S-1-1-0:R"])
                    .stdout(std::process::Stdio::null())
                    .status()
                    .unwrap();
                assert!(granted.success());
            }
        }),
    ];
    for (name, damage) in cases {
        if name == LINKED && !can_make_links() {
            // Not `eprintln!`, which a passing test's output leaves out.
            use std::io::Write;
            let not_tested = "NOT TESTED: that a linked plugin manifest fails closed. This account can't make links.";
            writeln!(std::io::stderr(), "{not_tested}").unwrap();
            continue;
        }
        let desktop = Desktop::new();
        desktop.save();
        desktop.make_newer("mail");
        damage(&desktop);
        let refused = desktop.start();
        assert!(
            matches!(refused.mode, StartupMode::FailedClosed(_)),
            "{name}: {:?}",
            refused.mode
        );
        assert!(refused.mounts.is_err() && refused.models.is_err(), "{name}");
        assert!(!refused.inbound, "{name}");
    }
}

#[test]
fn a_change_saved_meanwhile_keeps_the_left_out_plugins_record() {
    let mut desktop = Desktop::new();
    desktop.save();
    let readable = desktop.make_newer("mail");
    let kept = desktop
        .state
        .plugins
        .iter()
        .find(|p| p.id == "mail")
        .unwrap()
        .clone();
    desktop.start();
    // Someone removes another plugin, and the model providers with it.
    desktop.state.plugins.retain(|plugin| plugin.id != "board");
    desktop.state.copilot = None;
    desktop.save();
    let saved = crate::desktop_state::read(desktop.data.path())
        .unwrap()
        .unwrap();
    assert!(saved.plugins.contains(&kept));
    desktop.swap("mail", &readable);
    assert_eq!(desktop.start().mounts.unwrap().len(), 1);
}

#[test]
fn a_key_kept_only_in_mounts_json_survives_until_its_plugin_is_back() {
    const BEARER: &str = "synthetic-bearer-0123456789abcdef";
    let mut desktop = Desktop::new();
    for plugin in &mut desktop.state.plugins {
        if let Some(engine) = &mut plugin.engine {
            engine.file_fallback = true;
        }
    }
    let commit_with_key = |desktop: &Desktop| {
        commit_with_fallbacks(
            desktop.data.path(),
            &desktop.state,
            &profile(),
            SHELL_BUILD_ID,
            &HashMap::from([("mail".to_owned(), BEARER.to_owned())]),
        )
        .unwrap()
    };
    commit_with_key(&desktop);
    assert!(desktop.read("mounts.json").contains(BEARER));
    assert!(
        !desktop.at("keys").exists(),
        "the key is in mounts.json alone"
    );

    let readable = desktop.make_newer("mail");
    for _ in 0..2 {
        assert_eq!(desktop.start().mode, StartupMode::Managed);
        assert!(!desktop.read("mounts.json").contains(BEARER));
    }
    desktop.swap("mail", &readable);
    let back = desktop.start();
    assert_eq!(back.mode, StartupMode::Managed);
    assert_eq!(back.mounts.unwrap().len(), 1);
    assert!(desktop.read("mounts.json").contains(BEARER));

    // A token rotation cut off before it was committed leaves the new key there: the key file has the one that counts.
    desktop.make_newer("mail");
    let rotated = desktop
        .read("mounts.json")
        .replace(BEARER, "synthetic-rotated-0123456789abcdef");
    std::fs::write(desktop.at("mounts.json"), rotated).unwrap();
    assert_eq!(desktop.start().mode, StartupMode::Managed);
    desktop.swap("mail", &readable);
    desktop.start();
    assert!(desktop.read("mounts.json").contains(BEARER));

    // A damaged `mounts.json` may hold the only copy, so nothing is written over it.
    std::fs::remove_dir_all(desktop.at("keys")).unwrap();
    desktop.make_newer("mail");
    let held = desktop.read("mounts.json");
    let damaged = &held[..held.len() - 2];
    std::fs::write(desktop.at("mounts.json"), damaged).unwrap();
    let refused = desktop.start();
    assert_eq!(refused.mode, StartupMode::FailedClosed(INVALID));
    assert_eq!(desktop.read("mounts.json"), damaged);
    // Nor over an entry that says only in part that it is the engine's.
    for (part, broken) in [("\"proof_key\"", "\"proof\""), ("127.0.0.1", "127.0.0.2")] {
        let partial = held.replacen(part, broken, 1);
        assert_ne!(partial, held);
        std::fs::write(desktop.at("mounts.json"), &partial).unwrap();
        let refused = desktop.start();
        assert_eq!(refused.mode, StartupMode::FailedClosed(INVALID));
        assert_eq!(desktop.read("mounts.json"), partial);
    }
    std::fs::write(desktop.at("mounts.json"), damaged).unwrap();
    // Nor when a key file is there but holds no key, or is another instance's with the same token id.
    let token = desktop
        .state
        .plugins
        .iter()
        .find_map(|p| p.engine.as_ref()?.token_id.clone())
        .unwrap();
    crate::connection::ensure_dir_owner_only(&desktop.at("keys")).unwrap();
    let hollow = desktop.at(&format!("keys/mount-mail.{token}.key"));
    crate::connection::write_owner_only(&hollow, b"").unwrap();
    let other = desktop.at(&format!("keys/mount-other.{token}.key"));
    crate::connection::write_owner_only(&other, b"synthetic-other-0123456789abcdef").unwrap();
    let refused = desktop.start();
    assert_eq!(refused.mode, StartupMode::FailedClosed(INVALID));
    assert_eq!(desktop.read("mounts.json"), damaged);
    std::fs::remove_file(&hollow).unwrap();
    std::fs::write(desktop.at("mounts.json"), &held).unwrap();
    assert_eq!(desktop.start().mode, StartupMode::Managed);
    assert_eq!(std::fs::read_dir(desktop.at("keys")).unwrap().count(), 2);

    // Two engines with one token id: one's key is not the other's backup, and is not deleted with the other.
    let mail = |plugin: &&InstalledPlugin| plugin.id == "mail";
    let mail = desktop.state.plugins.iter().find(mail).unwrap();
    let mut twins = desktop.state.clone();
    twins.plugins.push(InstalledPlugin {
        id: "post".into(),
        ..mail.clone()
    });
    let left_out = [crate::unreadable::Unreadable {
        id: "mail".into(),
        reason: String::new(),
    }];
    let migrated = desktop.read("mounts.json");
    let renamed = held.replacen("\"mail\"", "\"other\"", 1);
    assert_ne!(renamed, held);
    let readable = desktop.swap("mail", b"{");
    for (mounts, manifest) in [
        (damaged, None),
        (&renamed, None),
        (&renamed, Some(&readable)),
    ] {
        if let Some(manifest) = manifest {
            desktop.swap("mail", manifest);
        }
        std::fs::write(desktop.at("mounts.json"), mounts).unwrap();
        let kept = crate::unreadable::keep_fallback_keys(desktop.data.path(), &twins, &left_out);
        assert_eq!(kept, Err(INVALID));
    }
    std::fs::write(desktop.at("mounts.json"), migrated).unwrap();
    crate::unreadable::delete_fallback_key(desktop.data.path(), &twins, mail, &token);
    assert_eq!(std::fs::read_dir(desktop.at("keys")).unwrap().count(), 2);

    // Uninstalling the plugin takes its own key along and no other, though its manifest can't be read.
    with_test_service_dir(&entries(&desktop.services), || {
        let host = crate::plugins::PluginHost::new(desktop.data.path(), None, SHELL_BUILD_ID);
        crate::plugins_ops::uninstall(&host, "mail").unwrap();
    });
    assert_eq!(std::fs::read_dir(desktop.at("keys")).unwrap().count(), 1);
    assert!(other.exists());
}

#[test]
fn the_login_service_goes_with_the_plugin_and_comes_back_with_it() {
    let desktop = Desktop::new();
    desktop.save();
    desktop.start();
    let launch = desktop.at("plugins/mail/launch.json");
    assert!(launch.exists() && desktop.login_entries() > 0);
    let readable = desktop.make_newer("mail");
    desktop.start();
    assert!(
        !launch.exists(),
        "nothing starts the engine at the next login"
    );
    assert_eq!(desktop.login_entries(), 0);
    desktop.swap("mail", &readable);
    desktop.start();
    assert!(launch.exists() && desktop.login_entries() > 0);
}

#[test]
fn a_pending_token_removal_waits_for_the_manifest_and_never_runs_the_left_out_engine() {
    // The token is from an older bundle, which can be read, of a plugin whose installed one can't; or the plugin was
    // uninstalled, whose bundle stays while the removal of its token is pending.
    for installed in [true, false] {
        a_pending_token_removal_waits(installed);
    }
}

fn a_pending_token_removal_waits(installed: bool) {
    let mut desktop = Desktop::new();
    let ran = desktop.at("engine-ran");
    let bundle = if installed {
        let older = desktop.at(&format!("plugins/mail/{}", "0".repeat(64)));
        let manifest = std::fs::read(desktop.manifest("mail")).unwrap();
        write(&older.join("plugin-manifest.json"), &manifest);
        older
    } else {
        desktop.bundle("mail")
    };
    // A script in the bundle stands in for the engine: on Windows only one of its own kind can be run.
    let (name, script) = if cfg!(windows) {
        let script = format!("@echo off\r\ntype nul > \"{}\"\r\n", ran.display());
        ("engines/old-engine.cmd", script)
    } else {
        let script = format!("#!/bin/sh\n: > '{}'\n", ran.display());
        ("engines/old-engine", script)
    };
    let engine = under(&bundle, name);
    write(&engine, script.as_bytes());
    #[cfg(unix)]
    std::fs::set_permissions(&engine, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    desktop.state.pending_revocations.push(PendingRevocation {
        plugin_id: "mail".into(),
        token_id: "old-token".into(),
        binary_path: engine,
        failed_at: "unix:1".into(),
    });
    if !installed {
        desktop.state.plugins.retain(|plugin| plugin.id != "mail");
    }
    desktop.save();
    let pending = || {
        crate::desktop_state::read(desktop.data.path())
            .unwrap()
            .unwrap()
            .pending_revocations
            .len()
    };
    let readable = desktop.make_newer("mail");
    desktop.start();
    assert!(!ran.exists(), "the engine's own program ran");
    assert_eq!(pending(), 1);
    if !installed {
        // A missing manifest can't be read either. An installed plugin's fails the whole desktop closed before this.
        std::fs::remove_file(desktop.manifest("mail")).unwrap();
        desktop.start();
        assert!(!ran.exists(), "the engine's own program ran");
        assert_eq!(pending(), 1);
        // Nor is one that names another plugin this plugin's.
        let text = String::from_utf8(readable.clone()).unwrap();
        let other = text.replacen("\"id\": \"mail\"", "\"id\": \"post\"", 1);
        assert_ne!(other, text);
        write(&desktop.manifest("mail"), other.as_bytes());
        desktop.start();
        assert!(!ran.exists(), "the engine's own program ran");
        assert_eq!(pending(), 1);
        write(&desktop.manifest("mail"), &readable);
    }
    desktop.swap("mail", &readable);
    // Another test's fork may hold the script open for a moment (`ETXTBSY`), which a later start gets past.
    for _ in 0..20 {
        desktop.start();
        if pending() == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(ran.exists());
    assert_eq!(pending(), 0);
}

#[test]
fn an_engine_that_can_not_be_confirmed_stopped_is_said_and_holds_nothing_else_back() {
    let desktop = Desktop::new();
    desktop.save();
    desktop.make_newer("mail");
    let quiet = desktop.start();
    assert_eq!(quiet.unreadable.len(), 1);
    assert_eq!(quiet.unreadable[0].id, "mail");
    assert!(quiet.unreadable[0].reason.contains(NEWER_KEY));
    assert!(quiet.engines_may_be_running.is_empty());

    // Something still listens on the engine's port.
    let port = desktop.engine_port();
    let listening = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
    let said = desktop.start();
    assert_eq!(said.mode, StartupMode::Managed);
    assert!(!said.models.unwrap().is_empty());
    assert_eq!(said.engines_may_be_running, ["mail"]);
    drop(listening);

    // A login entry that can't be removed: a folder with something in it.
    assert_eq!(desktop.login_entries(), 0);
    let svc =
        crate::service::service_id("mail", crate::keychain::custom_data_dir().as_deref()).unwrap();
    write(
        &entries(&desktop.services).join(format!("loam-plugin-{svc}.service/held")),
        b"",
    );
    let said = desktop.start();
    assert_eq!(said.mode, StartupMode::Managed);
    assert_eq!(said.engines_may_be_running, ["mail"]);
}

#[test]
fn the_reason_repeats_only_a_plain_short_name_of_the_manifests_own() {
    let desktop = Desktop::new();
    let manifest = std::fs::read_to_string(desktop.manifest("mail")).unwrap();
    let reason = |bytes: &[u8]| crate::plugin_manifest::read_or_reason(bytes).unwrap_err();
    let with_key = |key: &str| {
        reason(
            manifest
                .replacen(
                    '{',
                    &format!("{{{}: 1,", serde_json::to_string(key).unwrap()),
                    1,
                )
                .as_bytes(),
        )
    };
    assert_eq!(
        with_key("views2"),
        "its manifest has the key `views2`, which this Loam does not know"
    );
    let unnamed = "its manifest has a key this Loam does not know";
    for hostile in [
        "a\nforged log line",
        "<img src=x>",
        "\u{202e}abc",
        &"k".repeat(65),
        "",
    ] {
        assert_eq!(with_key(hostile), unnamed, "{hostile:?}");
    }
    assert_eq!(
        reason(manifest.replace("\"login\"", "\"cron\"").as_bytes()),
        "its manifest has the value `cron`, which this Loam does not know"
    );
    assert_eq!(
        reason(
            manifest
                .replacen(
                    "\"plugin_manifest_version\": 1",
                    "\"plugin_manifest_version\": 2",
                    1
                )
                .as_bytes()
        ),
        "its manifest is for a newer version of Loam"
    );
    assert_eq!(reason(b"{"), "its manifest is not valid JSON");
    assert_eq!(
        reason(b"[]"),
        "its manifest does not have the shape this Loam reads"
    );
    assert_eq!(
        reason(manifest.replace("\"apps/mail\"", "\"../mail\"").as_bytes()),
        "its manifest breaks a rule this Loam checks"
    );
}

#[test]
fn two_desktop_setups_alive_at_once_do_not_share_an_engine_port() {
    let first = Desktop::new();
    let second = Desktop::new();
    assert_ne!(
        first.engine_port(),
        second.engine_port(),
        "two live setups must not share a port"
    );

    let barrier = std::sync::Barrier::new(4);
    let concurrent: Vec<Desktop> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    Desktop::new()
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let ports: std::collections::BTreeSet<u16> = std::iter::once(first.engine_port())
        .chain(std::iter::once(second.engine_port()))
        .chain(concurrent.iter().map(Desktop::engine_port))
        .collect();
    assert_eq!(
        ports.len(),
        2 + concurrent.len(),
        "every live setup must hold a distinct port"
    );
}
