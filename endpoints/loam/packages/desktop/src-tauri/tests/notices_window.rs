//! #3838 integration tests for the read-only in-app Third-Party Notices window (`notices`,
//! `loam-notices` custom protocol): zero IPC permissions under Tauri's ACL, strict CSP headers and
//! `<meta>` policy, sandboxed `RUST_STANDARD_LIBRARY_NOTICES.html` frame, optional
//! `APPIMAGE_SYSTEM_NOTICES.txt` serving, symlink and traversal refusal, and navigation guard.
#[path = "support/test_dir.rs"]
mod test_dir;

use loam_desktop::models::Models;
use loam_desktop::mounts::Mounts;
use loam_desktop::notices_window::{
    APPIMAGE_SYSTEM_NOTICES_FILE, NOTICES_CSP_HEADER, NOTICES_CSP_META,
    NOTICES_EPHEMERAL_DIR_PREFIX, NOTICES_WINDOW, NoticesState, RUST_STD_FRAME_CSP,
    RUST_STD_NOTICES_FILE, THIRD_PARTY_NOTICES_FILE, may_navigate_notices, notices_origin,
    open_or_focus_notices, serve_notices, sweep_notices_webview_dirs,
};
use loam_desktop::setup_window::{SetupState, host_setup_origin};
use loam_desktop::site::{self, sandbox_origin, shell_origin};
use loam_desktop::{DataDirectory, InboundState, SiteState, handler};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::sync::Arc;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};
use tauri::{Manager, WebviewWindowBuilder};

fn empty() -> tauri::http::Response<Cow<'static, [u8]>> {
    tauri::http::Response::new(Cow::Borrowed(&[][..]))
}

const ALL_APP_COMMANDS: &[(&str, &str)] = &[
    ("mount_open", r#"{"instance":"missing"}"#),
    ("mount_send", r#"{"handle":1,"message":{}}"#),
    ("mount_close", r#"{"handle":1}"#),
    (
        "model_send",
        r#"{"provider":"claude","body":{"max_tokens":1,"messages":[]},"stream":1}"#,
    ),
    ("model_cancel", r#"{"stream":1}"#),
    ("inbound_reply", r#"{"ready":true}"#),
    ("setup_open", r#"{"section":"models"}"#),
    ("store_open", "{}"),
    ("store_read", r#"{"lease":"x","op":{"count":{}}}"#),
    ("store_write", r#"{"lease":"x","puts":[]}"#),
    ("store_move", r#"{"lease":"x","step":{"abort":{}}}"#),
    ("file_save", "{}"),
    ("setup_state_get", "{}"),
    ("setup_plugin_pick", r#"{"kind":"file"}"#),
    ("setup_plugin_inspect_bundled", r#"{"id":"mail"}"#),
    ("setup_plugin_cancel", r#"{"proposalId":"abc"}"#),
    (
        "setup_plugin_confirm",
        r#"{"proposalId":"abc","expectedBundleSha256":"0000"}"#,
    ),
    ("setup_plugin_uninstall", r#"{"pluginId":"mail"}"#),
    ("setup_plugin_retry_revocation", r#"{"tokenId":"tok_1"}"#),
    ("setup_plugin_rotate_token", r#"{"pluginId":"mail"}"#),
    (
        "setup_plugin_service_action",
        r#"{"pluginId":"mail","action":"status"}"#,
    ),
    ("setup_model_save", r#"{"id":"claude"}"#),
    ("setup_model_remove", r#"{"id":"claude","deleteKey":false}"#),
    ("setup_model_set_default", r#"{"id":"claude"}"#),
    ("setup_apply_reload", "{}"),
];

fn invoke_on(
    webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    cmd: &str,
    url: &str,
    origin: Option<&str>,
    body: Value,
) -> Result<tauri::ipc::InvokeResponseBody, Value> {
    let mut headers = tauri::http::HeaderMap::new();
    if let Some(origin) = origin {
        headers.insert("Origin", origin.parse().expect("valid header"));
    }
    get_ipc_response(
        webview,
        tauri::webview::InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().expect("valid URL"),
            body: InvokeBody::Json(body),
            headers,
            invoke_key: INVOKE_KEY.into(),
        },
    )
}

#[test]
fn notices_window_has_zero_ipc_permissions_under_tauri_acl() {
    let data = test_dir::test_dir();
    let bundled_factory: Arc<dyn Fn() -> site::Lookup + Send + Sync> =
        Arc::new(|| Box::new(|_| None));
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("loam", |_, _| empty())
        .register_uri_scheme_protocol("loam-sandbox", |_, _| empty())
        .register_uri_scheme_protocol("loam-host", |_, _| empty())
        .register_uri_scheme_protocol("loam-notices", |_, _| empty())
        .invoke_handler(handler())
        .manage(SiteState::new(site::Site::Bundled(Box::new(|_| None))))
        .manage(Arc::new(Mounts::new(Ok(Vec::new()))))
        .manage(Arc::new(Models::new(Ok(Vec::new()))))
        .manage(InboundState::default())
        .manage(DataDirectory(data.path().to_path_buf()))
        .manage(Arc::new(SetupState::new(bundled_factory, None)))
        .manage(Arc::new(NoticesState::new()))
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("mock app");

    let notices_wv = WebviewWindowBuilder::new(&app, NOTICES_WINDOW, Default::default())
        .build()
        .unwrap();

    for (cmd, body_str) in ALL_APP_COMMANDS {
        let body: Value = serde_json::from_str(body_str).unwrap();
        let err = invoke_on(
            &notices_wv,
            cmd,
            notices_origin(),
            Some(notices_origin()),
            body,
        )
        .unwrap_err();
        let text = err.to_string().to_ascii_lowercase();
        assert!(
            text.contains("not allowed") || text.contains("denied"),
            "expected ACL refusal for notices -> {cmd}, got: {text}"
        );
    }
    for cmd in [
        "plugin:updater|check",
        "plugin:event|listen",
        "plugin:window|close",
    ] {
        let err = invoke_on(
            &notices_wv,
            cmd,
            notices_origin(),
            Some(notices_origin()),
            json!({}),
        )
        .unwrap_err();
        let text = err.to_string().to_ascii_lowercase();
        assert!(text.contains("not allowed") || text.contains("denied"));
    }
}

#[test]
fn loam_notices_protocol_serves_viewer_assets_and_packaged_notices_with_strict_csp() {
    let dir = test_dir::test_dir();
    std::fs::write(
        dir.path().join(THIRD_PARTY_NOTICES_FILE),
        "Third-party notices for Loam 0.1.0\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join(RUST_STD_NOTICES_FILE),
        "<!doctype html><html><body>Rust std copyright</body></html>",
    )
    .unwrap();

    let get = |path: &str, root: Option<&std::path::Path>| {
        let req = tauri::http::Request::builder()
            .uri(format!("loam-notices://localhost{path}"))
            .body(Vec::new())
            .unwrap();
        serve_notices(root, "Loam", "0.1.0", &req)
    };

    let index = get("/", Some(dir.path()));
    assert_eq!(index.status(), 200);
    assert_eq!(
        index.headers().get("Content-Security-Policy").unwrap(),
        NOTICES_CSP_HEADER
    );
    assert_eq!(
        index.headers().get("X-Content-Type-Options").unwrap(),
        "nosniff"
    );
    let html = std::str::from_utf8(index.body()).unwrap();
    assert!(
        html.contains(NOTICES_CSP_META),
        "index.html must include strict <meta> CSP"
    );

    assert_eq!(get("/notices.css", Some(dir.path())).status(), 200);
    assert_eq!(get("/notices.js", Some(dir.path())).status(), 200);
    assert_eq!(
        get("/fonts/inter-latin-400-normal.woff2", Some(dir.path())).status(),
        200
    );

    // Without APPIMAGE_SYSTEM_NOTICES.txt, meta reports appImage: false and /notices/appimage-system.txt is 404.
    let meta_before = get("/meta.json", Some(dir.path()));
    assert_eq!(meta_before.status(), 200);
    let meta_json: Value = serde_json::from_slice(meta_before.body()).unwrap();
    assert_eq!(
        meta_json,
        json!({
            "product": "Loam",
            "version": "0.1.0",
            "files": {
                "thirdParty": true,
                "rustStd": true,
                "appImage": false,
            }
        })
    );
    assert_eq!(
        get("/notices/appimage-system.txt", Some(dir.path())).status(),
        404
    );

    // Adding APPIMAGE_SYSTEM_NOTICES.txt makes it visible in meta.json and served read-only.
    std::fs::write(
        dir.path().join(APPIMAGE_SYSTEM_NOTICES_FILE),
        "Bundled system libraries in Loam AppImage\n",
    )
    .unwrap();
    let meta_after: Value =
        serde_json::from_slice(get("/meta.json", Some(dir.path())).body()).unwrap();
    assert_eq!(meta_after["files"]["appImage"], json!(true));

    let third = get("/notices/third-party.txt", Some(dir.path()));
    assert_eq!(third.status(), 200);
    assert_eq!(
        std::str::from_utf8(third.body()).unwrap(),
        "Third-party notices for Loam 0.1.0\n"
    );

    let std_html = get("/notices/rust-std.html", Some(dir.path()));
    assert_eq!(std_html.status(), 200);
    assert_eq!(
        std_html.headers().get("Content-Security-Policy").unwrap(),
        RUST_STD_FRAME_CSP
    );
    assert!(
        std::str::from_utf8(std_html.body())
            .unwrap()
            .contains("Rust std copyright")
    );

    let appimage = get("/notices/appimage-system.txt", Some(dir.path()));
    assert_eq!(appimage.status(), 200);
    assert!(
        std::str::from_utf8(appimage.body())
            .unwrap()
            .contains("Bundled system libraries")
    );

    // Unknown routes, path traversal, missing resource dir and POST are refused with 404.
    for bad in [
        "/../tauri.conf.json",
        "/notices/../THIRD_PARTY_NOTICES.txt",
        "/notices/other.txt",
        "/api/anything",
    ] {
        assert_eq!(get(bad, Some(dir.path())).status(), 404, "path {bad}");
    }
    assert_eq!(get("/notices/third-party.txt", None).status(), 404);
    let post = tauri::http::Request::builder()
        .method("POST")
        .uri("loam-notices://localhost/notices/third-party.txt")
        .body(Vec::new())
        .unwrap();
    assert_eq!(
        serve_notices(Some(dir.path()), "Loam", "0.1.0", &post).status(),
        404
    );

    // Symlinks in place of a notice file are refused (never followed).
    #[cfg(unix)]
    {
        let secret = dir.path().join("secret.txt");
        std::fs::write(&secret, "not a notice").unwrap();
        let link = dir.path().join(APPIMAGE_SYSTEM_NOTICES_FILE);
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        assert_eq!(
            get("/notices/appimage-system.txt", Some(dir.path())).status(),
            404
        );
        let meta_link: Value =
            serde_json::from_slice(get("/meta.json", Some(dir.path())).body()).unwrap();
        assert_eq!(meta_link["files"]["appImage"], json!(false));
    }
}

#[test]
fn notices_navigation_guard_admits_only_notices_origin_documents() {
    for allowed in [
        format!("{}/", notices_origin()),
        format!("{}/index.html", notices_origin()),
        format!("{}/notices/rust-std.html", notices_origin()),
    ] {
        let url: tauri::Url = allowed.parse().unwrap();
        assert!(may_navigate_notices(&url), "must admit {allowed}");
    }
    for denied in [
        format!("{}/", shell_origin()),
        format!("{}/", sandbox_origin()),
        format!("{}/", host_setup_origin()),
        format!("{}/notices/third-party.txt", notices_origin()),
        format!("{}:8080/", notices_origin()),
        "https://example.com/".to_string(),
        "file:///etc/passwd".to_string(),
        "javascript:alert(1)".to_string(),
    ] {
        let url: tauri::Url = denied.parse().unwrap();
        assert!(!may_navigate_notices(&url), "must refuse {denied}");
    }
}

#[test]
fn open_or_focus_notices_creates_singleton_window_and_cleans_ephemeral_profile() {
    let data = test_dir::test_dir();
    let notices_state = Arc::new(NoticesState::new());
    let app = mock_builder()
        .register_uri_scheme_protocol("loam-notices", |_, _| empty())
        .manage(DataDirectory(data.path().to_path_buf()))
        .manage(notices_state.clone())
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("mock app");

    // Calling open_or_focus_notices twice (including concurrently) opens one singleton window and keeps
    // its ephemeral directory intact rather than racing or clearing it.
    open_or_focus_notices(app.handle()).unwrap();
    assert!(app.get_webview_window(NOTICES_WINDOW).is_some());
    let first_dir = notices_state.ephemeral_dir();
    #[cfg(not(target_os = "macos"))]
    {
        let dir = first_dir
            .as_ref()
            .expect("non-macOS opens an ephemeral notices webview dir");
        assert!(dir.is_dir());
    }

    open_or_focus_notices(app.handle()).unwrap();
    assert_eq!(notices_state.ephemeral_dir(), first_dir);

    notices_state.on_notices_closed();
    assert!(notices_state.ephemeral_dir().is_none());
    #[cfg(not(target_os = "macos"))]
    if let Some(dir) = first_dir {
        assert!(!dir.exists());
    }
}

#[test]
fn sweep_notices_webview_dirs_removes_only_ephemeral_notices_dirs() {
    let dir = test_dir::test_dir();
    let stale = dir
        .path()
        .join(format!("{NOTICES_EPHEMERAL_DIR_PREFIX}abc"));
    let keep = dir.path().join("webview");
    test_dir::create_dir_all(&stale).unwrap();
    test_dir::create_dir_all(&keep).unwrap();
    sweep_notices_webview_dirs(dir.path());
    assert!(!stale.exists());
    assert!(keep.exists());
}
