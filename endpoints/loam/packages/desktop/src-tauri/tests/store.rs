//! P6-D8 (phase 6 specification, 10.5): `loam-desktop store backup` and `store path` resolve `<store dir>` before
//! Tauri starts, so their rule must be the one the running app reads from Tauri, `app_local_data_dir()`.
#[path = "support/test_dir.rs"]
mod test_dir;

use tauri::Manager;
use tauri::test::mock_builder;

#[test]
fn p6_d8_store_path_and_the_running_app_agree() {
    let app = mock_builder()
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("a mock app");
    let tauri_rule = app.path().app_local_data_dir().ok();
    assert!(tauri_rule.is_some());
    assert_eq!(tauri_rule, loam_desktop::store::platform_dir());
    // On Windows the local data directory, not the Roaming one `<app data>` uses.
    if cfg!(windows) {
        assert_ne!(tauri_rule, loam_desktop::connection::data_directory());
    }
}

/// 10.5's "One writer": a process that lost `store.lock` opens no `host-setup` window by any path, and `setup_open`
/// answers the lock's code, so nothing it does writes the running process's state.
#[test]
fn p6_d8_a_process_without_the_lock_opens_no_host_setup() {
    use loam_desktop::models::Models;
    use loam_desktop::mounts::Mounts;
    use loam_desktop::setup_window::{
        HOST_SETUP, SetupSection, SetupState, open_or_focus_host_setup,
    };
    use loam_desktop::site::{self, shell_origin};
    use loam_desktop::{DataDirectory, InboundState, MAIN, SiteState, handler, setup_ipc, store};
    use serde_json::{Value, json};
    use std::borrow::Cow;
    use std::sync::Arc;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response};

    fn empty() -> tauri::http::Response<Cow<'static, [u8]>> {
        tauri::http::Response::new(Cow::Borrowed(&[][..]))
    }
    let data = test_dir::test_dir();
    let bundled_factory: Arc<dyn Fn() -> site::Lookup + Send + Sync> =
        Arc::new(|| Box::new(|_| None));
    let app = mock_builder()
        .register_uri_scheme_protocol("loam", |_, _| empty())
        .register_uri_scheme_protocol("loam-sandbox", |_, _| empty())
        .register_uri_scheme_protocol("loam-host", |_, _| empty())
        .invoke_handler(handler())
        .manage(SiteState::new(site::Site::Bundled(Box::new(|_| None))))
        .manage(Arc::new(Mounts::new(Ok(Vec::new()))))
        .manage(Arc::new(Models::new(Ok(Vec::new()))))
        .manage(InboundState::default())
        .manage(Arc::new(store::StoreHandle::failed(store::LOCKED)))
        .manage(DataDirectory(data.path().to_path_buf()))
        .manage(Arc::new(SetupState::new(
            bundled_factory,
            Some(store::LOCKED),
        )))
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("a mock app");
    let webview = tauri::WebviewWindowBuilder::new(&app, MAIN, Default::default())
        .build()
        .expect("the main webview");
    let call = |command: &str, body: Value| {
        let mut headers = tauri::http::HeaderMap::new();
        headers.insert("Origin", shell_origin().parse().expect("a header value"));
        get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: shell_origin().parse().expect("a URL"),
                body: InvokeBody::Json(body),
                headers,
                invoke_key: INVOKE_KEY.into(),
            },
        )
    };
    assert_eq!(
        call("setup_open", json!({ "section": "plugins" })).unwrap_err(),
        json!(store::LOCKED)
    );
    assert_eq!(
        call("store_open", json!({})).unwrap_err()["code"],
        json!(store::LOCKED)
    );
    open_or_focus_host_setup(app.handle(), SetupSection::Models).expect("nothing to open");
    // A plugin file, as single instance or macOS's `Opened` forwards one.
    setup_ipc::handle_os_plugin_open(app.handle(), data.path().join("board.loam-plugin"));
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(app.get_webview_window(HOST_SETUP).is_none());
    assert_eq!(
        std::fs::read_dir(data.path()).unwrap().count(),
        0,
        "nothing written to the data directory"
    );
}
