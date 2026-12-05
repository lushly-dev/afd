use super::*;

#[test]
fn only_the_shell_and_its_frames_load_in_the_main_window() {
    let shell: tauri::Url = format!("{}/personal", site::shell_origin())
        .parse()
        .unwrap();
    assert!(may_navigate(&shell));
    for other in [
        "https://example.com",
        "http://loam.localhost:8080",
        "tauri://localhost",
        "file:///etc/passwd",
    ] {
        let url: tauri::Url = format!("{other}/").parse().unwrap();
        assert!(!may_navigate(&url), "{other}");
    }
    let sandbox: tauri::Url = format!("{}/sandbox/proxy.html", site::sandbox_origin())
        .parse()
        .unwrap();
    let srcdoc: tauri::Url = "about:srcdoc".parse().unwrap();
    // WebKitGTK asks of frames as well; WebView2 of the main frame alone.
    assert_eq!(may_navigate(&sandbox), cfg!(not(windows)));
    assert_eq!(may_navigate(&srcdoc), cfg!(not(windows)));
}

/// #2793: the polyfill runs only where the webview has no scoped registries, and says so once it has.
#[test]
fn the_polyfill_runs_first_and_only_without_scoped_registries() {
    let script = scoped_registry_script();
    if SCOPED_REGISTRY_POLYFILL.is_empty() {
        assert!(
            script.is_empty(),
            "nothing runs, or claims to, without the polyfill"
        );
        return;
    }
    // WebView2 runs an initialization script in every frame; this one returns in all but the top.
    assert!(script.starts_with(
        "(() => { if (window !== window.top) return; try { const registry = new CustomElementRegistry();"
    ));
    assert!(script.contains("if (root.customElementRegistry === registry) return; } catch {}"));
    assert!(script.contains(SCOPED_REGISTRY_POLYFILL));
    assert!(script.ends_with("globalThis.__scopedRegistryPolyfillApplied = true; })();"));
}

#[test]
fn the_capability_files_pin_the_main_and_host_setup_command_surfaces() {
    let main_file: Value = serde_json::from_str(include_str!("../capabilities/main.json")).unwrap();
    assert_eq!(main_file["local"], true);
    assert_eq!(main_file["webviews"], serde_json::json!([MAIN]));
    assert!(
        main_file.get("windows").is_none()
            && main_file.get("remote").is_none()
            && main_file.get("platforms").is_none()
    );
    assert_eq!(
        main_file["permissions"],
        serde_json::json!([
            "allow-mount-open",
            "allow-mount-send",
            "allow-mount-close",
            "allow-model-send",
            "allow-model-cancel",
            "allow-inbound-reply",
            "allow-setup-open",
            "allow-store-open",
            "allow-store-read",
            "allow-store-write",
            "allow-store-move"
        ])
    );

    let setup_file: Value =
        serde_json::from_str(include_str!("../capabilities/host-setup.json")).unwrap();
    assert_eq!(setup_file["local"], true);
    assert_eq!(
        setup_file["webviews"],
        serde_json::json!([setup_window::HOST_SETUP])
    );
    assert!(
        setup_file.get("windows").is_none()
            && setup_file.get("remote").is_none()
            && setup_file.get("platforms").is_none()
    );
    assert_eq!(
        setup_file["permissions"],
        serde_json::json!([
            "allow-setup-state-get",
            "allow-setup-plugin-pick",
            "allow-setup-plugin-inspect-bundled",
            "allow-setup-plugin-cancel",
            "allow-setup-plugin-confirm",
            "allow-setup-plugin-uninstall",
            "allow-setup-plugin-retry-revocation",
            "allow-setup-plugin-rotate-token",
            "allow-setup-plugin-service-action",
            "allow-setup-model-save",
            "allow-setup-model-remove",
            "allow-setup-model-set-default",
            "allow-setup-apply-reload"
        ])
    );
}

const SIGNED_PAGE: &str = "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'\"><title>Loam Signed</title>";

fn test_bundled() -> site::Lookup {
    Box::new(|path| match path {
        "index.html" => Some(SIGNED_PAGE.as_bytes().to_vec()),
        "assets/app.js" => Some(b"console.log('signed');".to_vec()),
        "sandbox/proxy.html" => Some(b"<p>signed-proxy</p>".to_vec()),
        "deployment.json" => Some(b"{\"from\":\"bundled\"}".to_vec()),
        _ => None,
    })
}

fn get_site(
    site: &site::Site,
    sandbox: bool,
    path: &str,
    accept: &str,
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    let req = tauri::http::Request::builder()
        .uri(format!("loam://localhost{path}"))
        .header("accept", accept)
        .body(Vec::new())
        .unwrap();
    site::serve(site, sandbox, &req)
}

fn install_view_plugin(data: &std::path::Path) -> desktop_state::DesktopState {
    let bundle_sha = "1".repeat(64);
    let root = data.join("plugins/board").join(&bundle_sha);
    std::fs::create_dir_all(root.join("apps/board/dist")).unwrap();
    std::fs::write(
        root.join("plugin-manifest.json"),
        br#"{"plugin_manifest_version":1,"plugin":{"id":"board","title":"Board","version":"1.0.0","description":"Board."},"apps":[{"id":"board","path":"apps/board"}]}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("apps/board/app-manifest.json"),
        br#"{"manifest_version":1,"protocol":1,"plugin":{"title":"Board","version":"1.0.0","description":"Board.","id":"board","kind":"view","domains":["board"]},"view":{}}"#,
    )
    .unwrap();
    std::fs::write(root.join("apps/board/dist/view.js"), b"export const v = 1;").unwrap();
    let mut state = desktop_state::DesktopState::fresh();
    state.plugins.push(desktop_state::InstalledPlugin {
        id: "board".into(),
        bundle_sha256: bundle_sha,
        engine: None,
    });
    state
}

#[test]
fn p5_s9_6_shell_build_id_is_a_compile_time_sha256_digest() {
    let digest = materialize::SHELL_BUILD_ID
        .strip_prefix("sha256-")
        .expect("sha256- prefix");
    assert!(
        desktop_state::hex64(digest),
        "{}",
        materialize::SHELL_BUILD_ID
    );
}

#[test]
fn p5_s9_6_cli_mode_serves_site_index_untouched_without_creating_state_lock() {
    let data = tempfile::tempdir().unwrap();
    let site_dir = data.path().join("site");
    std::fs::create_dir_all(&site_dir).unwrap();
    let cli_html = "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'\"><title>CLI Dev Site</title>";
    std::fs::write(site_dir.join("index.html"), cli_html).unwrap();
    // Even an orphaned `.staging` directory is left untouched in `cli` mode.
    std::fs::create_dir_all(data.path().join(".staging")).unwrap();

    let profile = materialize::Profile::default_profile();
    let startup = startup_prepare(
        data.path(),
        &profile,
        materialize::SHELL_BUILD_ID,
        test_bundled(),
    );
    assert_eq!(startup.mode, StartupMode::Cli);
    assert!(!startup.reconciled);
    assert!(!data.path().join(desktop_state::LOCK_FILE).exists());
    assert!(data.path().join(".staging").exists());

    let resp = get_site(&startup.site, false, "/", "text/html");
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.body().as_ref(), cli_html.as_bytes());
}

#[test]
fn p5_s9_6_fresh_managed_install_sweeps_orphans_and_serves_bundled_shell() {
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(data.path().join("plugins/.staging/stale")).unwrap();
    std::fs::create_dir_all(data.path().join("plugins/mail")).unwrap();
    std::fs::write(data.path().join("plugins/mail/launch.pending.json"), b"{}").unwrap();

    let profile = materialize::Profile::default_profile();
    let startup = startup_prepare(
        data.path(),
        &profile,
        materialize::SHELL_BUILD_ID,
        test_bundled(),
    );
    assert_eq!(startup.mode, StartupMode::Managed);
    assert!(!startup.reconciled);
    assert!(!startup.inbound);
    assert!(startup.mounts.as_ref().unwrap().is_empty());
    assert!(startup.models.as_ref().unwrap().is_empty());
    assert!(data.path().join(desktop_state::LOCK_FILE).is_file());
    assert!(!data.path().join("plugins/.staging").exists());
    assert!(
        !data
            .path()
            .join("plugins/mail/launch.pending.json")
            .exists()
    );

    let resp = get_site(&startup.site, false, "/", "text/html");
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.body().as_ref(), SIGNED_PAGE.as_bytes());
}

#[cfg(unix)]
#[test]
fn p5_s9_6_non_owner_only_desktop_state_fails_closed_with_desktop_state_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let data = tempfile::tempdir().unwrap();
    let state = install_view_plugin(data.path());
    let profile = materialize::Profile::default_profile();
    materialize::commit(data.path(), &state, &profile, "build-1").unwrap();

    // Loosen permissions on `desktop-state.json` to 0644.
    let state_file = data.path().join(desktop_state::FILE);
    std::fs::set_permissions(&state_file, std::fs::Permissions::from_mode(0o644)).unwrap();

    let startup = startup_prepare(data.path(), &profile, "build-1", test_bundled());
    assert_eq!(
        startup.mode,
        StartupMode::FailedClosed(desktop_state::PERMISSIONS)
    );
    assert_eq!(startup.mounts.err(), Some(desktop_state::PERMISSIONS));
    assert_eq!(startup.models.err(), Some(desktop_state::PERMISSIONS));
    assert!(!startup.inbound);
    // Must serve bundled shell only, NOT the disk deployment.json.
    let deploy = get_site(&startup.site, false, "/deployment.json", "application/json");
    assert_eq!(deploy.body().as_ref(), b"{\"from\":\"bundled\"}");
}

#[test]
fn p5_s9_6_managed_startup_reconciles_sweeps_orphans_and_ignores_planted_shell_files() {
    let data = tempfile::tempdir().unwrap();
    let state = install_view_plugin(data.path());
    let profile = materialize::Profile::default_profile();
    materialize::commit(data.path(), &state, &profile, "build-old").unwrap();

    // Plant orphans and tampered shell files, and remove `mounts.json` to force reconciliation.
    std::fs::create_dir_all(data.path().join("plugins/.staging/orphan")).unwrap();
    std::fs::write(data.path().join("plugins/board/launch.pending.json"), b"{}").unwrap();
    std::fs::remove_file(data.path().join("mounts.json")).unwrap();
    std::fs::write(data.path().join("site/index.html"), b"PLANTED-BEFORE-BOOT").unwrap();

    let startup = startup_prepare(
        data.path(),
        &profile,
        materialize::SHELL_BUILD_ID,
        test_bundled(),
    );
    assert_eq!(startup.mode, StartupMode::Managed);
    assert!(startup.reconciled);
    assert!(startup.inbound);
    assert!(!data.path().join("plugins/.staging").exists());
    assert!(
        !data
            .path()
            .join("plugins/board/launch.pending.json")
            .exists()
    );
    assert_eq!(
        std::fs::read_to_string(data.path().join("site/.loam-shell-build")).unwrap(),
        format!("{}\n", materialize::SHELL_BUILD_ID)
    );

    // Even if shell files are planted on disk AFTER startup, `Site::Managed` ignores them
    // while serving `deployment.json` and `apps/*` from disk and rewriting `frame-src` in memory.
    std::fs::create_dir_all(data.path().join("site/assets")).unwrap();
    std::fs::write(data.path().join("site/index.html"), b"PLANTED-AFTER-BOOT").unwrap();
    std::fs::write(data.path().join("site/assets/app.js"), b"planted();").unwrap();

    let index = get_site(&startup.site, false, "/", "text/html");
    assert_eq!(index.status(), 200);
    let html = std::str::from_utf8(index.body()).unwrap();
    assert!(html.contains("<title>Loam Signed</title>"));
    assert!(html.contains(&format!("frame-src {};", site::sandbox_origin())));
    assert_eq!(
        index.headers()["content-security-policy"],
        format!(
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src {}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            site::sandbox_origin()
        )
    );
    let asset = get_site(&startup.site, false, "/assets/app.js", "*/*");
    assert_eq!(asset.body().as_ref(), b"console.log('signed');");
    let deploy = get_site(&startup.site, false, "/deployment.json", "application/json");
    assert!(String::from_utf8_lossy(deploy.body()).contains("\"instance\": \"board\""));
    let app_file = get_site(&startup.site, false, "/apps/board/dist/view.js", "*/*");
    assert_eq!(app_file.body().as_ref(), b"export const v = 1;");

    // `SiteState` supports in-place swapping without restarting the host.
    let site_state = SiteState::new(startup.site);
    site_state.swap(site::Site::Bundled(test_bundled()));
    let swapped = get_site(&site_state.current(), false, "/", "text/html");
    assert_eq!(swapped.body().as_ref(), SIGNED_PAGE.as_bytes());
}

#[test]
fn p5_s9_6_generated_context_bundled_lookup_decompresses_html_and_returns_404_for_missing() {
    let mut context: tauri::Context<tauri::test::MockRuntime> =
        tauri::generate_context!("tauri.conf.json", test = true);
    let shared = share_context_assets(&mut context);

    // `Site::Bundled` backed by the real generated `EmbeddedAssets` serves decompressed UTF-8 HTML
    // and returns 404 for absent assets (no SPA fallback to `index.html`).
    let bundled_site = site::Site::Bundled(bundled_lookup(shared.clone()));
    let index = get_site(&bundled_site, false, "/", "text/html");
    assert_eq!(index.status(), 200);
    let html = std::str::from_utf8(index.body()).expect("decompressed UTF-8 HTML");
    assert!(html.to_ascii_lowercase().contains("<!doctype html>"));
    assert_eq!(
        get_site(&bundled_site, false, "/assets/does-not-exist.js", "*/*").status(),
        404
    );

    // `Site::Managed` backed by the same `EmbeddedAssets` also decodes and serves `/` cleanly.
    let data = tempfile::tempdir().unwrap();
    let site_dir = data.path().join("site");
    std::fs::create_dir_all(&site_dir).unwrap();
    std::fs::write(site_dir.join("deployment.json"), b"{\"from\":\"disk\"}").unwrap();
    let managed_site = site::Site::managed(&site_dir, bundled_lookup(shared), "'none'").unwrap();
    let managed_index = get_site(&managed_site, false, "/", "text/html");
    assert_eq!(managed_index.status(), 200);
    let managed_html = std::str::from_utf8(managed_index.body()).expect("managed UTF-8 HTML");
    assert!(
        managed_html
            .to_ascii_lowercase()
            .contains("<!doctype html>")
    );
    assert_eq!(
        get_site(&managed_site, false, "/deployment.json", "application/json")
            .body()
            .as_ref(),
        b"{\"from\":\"disk\"}"
    );
}

#[test]
fn p5_s9_6_invalid_desktop_state_and_dangling_symlink_fail_closed() {
    // Corrupt JSON fails closed with `DESKTOP_STATE_INVALID`.
    let data = tempfile::tempdir().unwrap();
    connection::write_owner_only(&data.path().join(desktop_state::FILE), b"{not-json").unwrap();
    let profile = materialize::Profile::default_profile();
    let startup = startup_prepare(data.path(), &profile, "build-1", test_bundled());
    assert_eq!(
        startup.mode,
        StartupMode::FailedClosed(desktop_state::INVALID)
    );
    assert_eq!(startup.mounts.err(), Some(desktop_state::INVALID));
    assert_eq!(startup.models.err(), Some(desktop_state::INVALID));
    assert!(!startup.inbound);

    // Valid state referencing a missing plugin bundle fails closed with `DESKTOP_STATE_INVALID`.
    let data2 = tempfile::tempdir().unwrap();
    let mut missing_bundle = desktop_state::DesktopState::fresh();
    missing_bundle.plugins.push(desktop_state::InstalledPlugin {
        id: "ghost".into(),
        bundle_sha256: "a".repeat(64),
        engine: None,
    });
    connection::write_owner_only(
        &data2.path().join(desktop_state::FILE),
        &desktop_state::bytes(&missing_bundle),
    )
    .unwrap();
    let startup2 = startup_prepare(data2.path(), &profile, "build-1", test_bundled());
    assert_eq!(
        startup2.mode,
        StartupMode::FailedClosed(desktop_state::INVALID)
    );
    assert!(!startup2.inbound);

    // Dangling symlink at `desktop-state.json` (even beside a `site/index.html`) fails closed
    // with `DESKTOP_STATE_PERMISSIONS` rather than falling into `cli` mode.
    #[cfg(unix)]
    {
        let data3 = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(data3.path().join("site")).unwrap();
        std::fs::write(data3.path().join("site/index.html"), SIGNED_PAGE).unwrap();
        std::os::unix::fs::symlink(
            data3.path().join("nonexistent-target.json"),
            data3.path().join(desktop_state::FILE),
        )
        .unwrap();
        let startup3 = startup_prepare(data3.path(), &profile, "build-1", test_bundled());
        assert_eq!(
            startup3.mode,
            StartupMode::FailedClosed(desktop_state::PERMISSIONS)
        );
        assert_eq!(startup3.mounts.err(), Some(desktop_state::PERMISSIONS));
        assert!(!startup3.inbound);
    }
}

#[test]
fn p5_s9_6_non_default_profile_reconciles_scoped_mount_keychain_service() {
    let data = tempfile::tempdir().unwrap();
    let bundle_sha = "3".repeat(64);
    let root = data.path().join("plugins/mail").join(&bundle_sha);
    std::fs::create_dir_all(root.join("apps/mail")).unwrap();
    std::fs::create_dir_all(root.join("engines/linux-x64")).unwrap();
    std::fs::write(root.join("engines/linux-x64/mail-engine"), b"\x7fELF").unwrap();
    std::fs::write(
        root.join("plugin-manifest.json"),
        format!(
            r#"{{"plugin_manifest_version":1,"plugin":{{"id":"mail","title":"Mail","version":"1.0.0","description":"Mail."}},"apps":[{{"id":"mail","path":"apps/mail"}}],"engine":{{"id":"mail-engine","kind":"http-service","mount_app":"mail","service_mode":"login","artifacts":{{"linux-x64":{{"path":"engines/linux-x64/mail-engine","sha256":"{}"}}}},"auth":{{"mode":"agent"}},"mount":{{"audience":"person"}}}}}}"#,
            "0".repeat(64)
        ),
    )
    .unwrap();
    std::fs::write(
        root.join("apps/mail/app-manifest.json"),
        br#"{"manifest_version":1,"protocol":1,"plugin":{"title":"Mail","version":"1.0.0","description":"Mail.","id":"mail","kind":"mounted","domains":["mail"]},"mount":{"transport":"http","prefix":"mail"}}"#,
    )
    .unwrap();

    let mut state = desktop_state::DesktopState::fresh();
    state.plugins.push(desktop_state::InstalledPlugin {
        id: "mail".into(),
        bundle_sha256: bundle_sha,
        engine: Some(desktop_state::EngineState {
            port: 17405,
            token_id: Some("tok_p1".into()),
            proof_key: Some("c".repeat(64)),
            file_fallback: false,
        }),
    });
    connection::write_owner_only(
        &data.path().join(desktop_state::FILE),
        &desktop_state::bytes(&state),
    )
    .unwrap();

    let scoped_service = keychain::mount_service(Some(data.path()));
    assert!(scoped_service.starts_with("loam-plugin-mount-"));
    let profile = materialize::Profile {
        sandbox_origin: site::sandbox_origin(),
        mount_keychain: &scoped_service,
    };
    // Reconciling registers the engine's login service: keep it in a temporary folder, never the
    // host's `systemd --user`, LaunchAgents or `Run` key (#4256).
    let services = tempfile::tempdir().unwrap();
    let startup = service::with_test_service_dir(services.path(), || {
        startup_prepare(
            data.path(),
            &profile,
            materialize::SHELL_BUILD_ID,
            test_bundled(),
        )
    });
    assert_eq!(startup.mode, StartupMode::Managed);
    assert!(startup.reconciled);
    if plugin_manifest::Target::current() == Some(plugin_manifest::Target::LinuxX64) {
        // `loam-plugin-mail.service`, or `loam-plugin-mail-<profile>.service` while another test
        // has `LOAM_DESKTOP_DATA_DIR` set.
        let unit = std::fs::read_dir(services.path()).unwrap().any(|entry| {
            let name = entry.unwrap().file_name();
            let name = name.to_string_lossy();
            name.starts_with("loam-plugin-mail") && name.ends_with(".service")
        });
        assert!(unit, "no systemd unit in the test's service folder");
    }
    let mounts_text = std::fs::read_to_string(data.path().join("mounts.json")).unwrap();
    assert!(mounts_text.contains(&format!("\"keychain\": \"{scoped_service}\"")));
    assert!(mounts_text.contains("\"account\": \"mail.tok_p1\""));
}

#[cfg(unix)]
#[test]
fn p5_s9_6_sweep_failure_fails_closed_before_opening_main() {
    use std::os::unix::fs::PermissionsExt;
    // Skip only if running as root (root bypasses directory write permission checks).
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let data = tempfile::tempdir().unwrap();
    let locked_dir = data.path().join("plugins/mail");
    std::fs::create_dir_all(&locked_dir).unwrap();
    std::fs::write(locked_dir.join("launch.pending.json"), b"{}").unwrap();
    // Make `plugins/mail` read+execute only so unlinking `launch.pending.json` fails with EACCES.
    std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o500)).unwrap();

    let profile = materialize::Profile::default_profile();
    let startup = startup_prepare(
        data.path(),
        &profile,
        materialize::SHELL_BUILD_ID,
        test_bundled(),
    );
    // Restore permissions before asserting so TempDir cleanup always succeeds.
    std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert_eq!(startup.mode, StartupMode::FailedClosed(materialize::FAILED));
    assert_eq!(startup.mounts.err(), Some(materialize::FAILED));
    assert_eq!(startup.models.err(), Some(materialize::FAILED));
    assert!(!startup.inbound);
}
