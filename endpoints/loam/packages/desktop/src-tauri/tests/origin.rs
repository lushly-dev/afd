//! P6-D4's origin case (phase 6 specification, 10.2 as amended by the coordinator on 2026-11-16): an `invoke`
//! that reaches a command from anywhere but the shell is refused by the command's own origin check. It runs
//! through Tauri's IPC on its mock runtime, with the app's own configuration and capability and its two schemes
//! registered, so Tauri's ACL decides as it does in the app: it lets the sandbox's origin through, as a local
//! one, and only the check refuses it. Phase 5's step 2 adds `model_send` and `model_cancel` (its 4.2 and
//! P5-A3: "from the sandbox proxy and a view it is refused"), and step 11b `inbound_reply` (10.8 and P6-D6: "from the
//! proxy frame or a view is refused"). Step 11d adds the store file's four commands (10.5): refused from each frame,
//! by effect, since a count read from the shell before and after shows nothing written. D275 adds `file_save`: refused
//! from each frame before it asks the person anything.
#[path = "support/test_dir.rs"]
mod test_dir;

use loam_desktop::file_save::{self, FileSaves};
use loam_desktop::models::{Models, PROVIDER_UNKNOWN};
use loam_desktop::mounts::{INSTANCE_UNKNOWN, Mounts};
use loam_desktop::setup_window::{SetupState, host_setup_origin};
use loam_desktop::site::{self, sandbox_origin, shell_origin};
use loam_desktop::store;
use loam_desktop::{DataDirectory, InboundState, MAIN, ORIGIN_REFUSED, SiteState, handler};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::sync::Arc;
use tauri::WebviewWindowBuilder;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};

fn empty() -> tauri::http::Response<Cow<'static, [u8]>> {
    tauri::http::Response::new(Cow::Borrowed(&[][..]))
}

#[test]
fn p6_d4_an_invoke_from_a_frame_is_refused_by_the_origin_check_itself() {
    let data = test_dir::test_dir();
    let bundled_factory: Arc<dyn Fn() -> site::Lookup + Send + Sync> =
        Arc::new(|| Box::new(|_| None));
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("loam", |_, _| empty())
        .register_uri_scheme_protocol("loam-sandbox", |_, _| empty())
        .register_uri_scheme_protocol("loam-host", |_, _| empty())
        .invoke_handler(handler())
        .manage(SiteState::new(site::Site::Bundled(Box::new(|_| None))))
        .manage(Arc::new(Mounts::new(Ok(Vec::new()))))
        .manage(Arc::new(Models::new(Ok(Vec::new()))))
        .manage(InboundState::default())
        .manage(FileSaves::choosing(|_| {
            panic!("a refused save asks the person nothing")
        }))
        .manage(Arc::new(store::start(data.path(), false, false)))
        .manage(DataDirectory(data.path().to_path_buf()))
        .manage(Arc::new(SetupState::new(bundled_factory, None)))
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("a mock app");
    let webview = WebviewWindowBuilder::new(&app, MAIN, Default::default())
        .build()
        .expect("the main webview");
    // As Tauri's fetch delivers a request: its URL from the frame's origin, and the browser's `Origin` header.
    let call = |command: &str, url: &str, origin: Option<&str>, body: Value| {
        let mut headers = tauri::http::HeaderMap::new();
        if let Some(origin) = origin {
            headers.insert("Origin", origin.parse().expect("a header value"));
        }
        // Even a complete file with the shell's display headers needs the shell origin.
        let body = if command == "file_save" {
            headers.insert(file_save::NAME_HEADER, "icon.png".parse().unwrap());
            headers.insert(file_save::APP_HEADER, "pictures".parse().unwrap());
            InvokeBody::Raw(vec![1, 2, 3])
        } else {
            InvokeBody::Json(body)
        };
        get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: url.parse().expect("a URL"),
                body,
                headers,
                invoke_key: INVOKE_KEY.into(),
            },
        )
    };
    let commands = [
        ("mount_open", json!({ "instance": "missing" })),
        ("mount_send", json!({ "handle": 1, "message": {} })),
        ("mount_close", json!({ "handle": 1 })),
        (
            "model_send",
            json!({ "provider": "claude", "body": { "max_tokens": 1, "messages": [] }, "stream": 1 }),
        ),
        ("model_cancel", json!({ "stream": 1 })),
        (
            "inbound_reply",
            json!({ "id": 1, "message": { "jsonrpc": "2.0", "id": 1, "result": {} } }),
        ),
        ("inbound_reply", json!({ "ready": true })),
        ("setup_open", json!({ "section": "models" })),
        ("store_open", json!({})),
        ("store_read", json!({ "lease": "x", "op": { "count": {} } })),
        (
            "store_write",
            json!({ "lease": "x", "puts": [{ "table": "t", "id": "x", "value": "{}" }] }),
        ),
        (
            "store_move",
            json!({ "lease": "x", "step": { "begin": {} } }),
        ),
        ("file_save", json!({})),
    ];

    // The shell opens the store, makes the new profile's file `ready` and reads its count: the baseline every refused
    // frame's write is measured against.
    let opened = call(
        "store_open",
        shell_origin(),
        Some(shell_origin()),
        json!({}),
    )
    .unwrap()
    .deserialize::<Value>()
    .unwrap();
    let lease = opened["lease"].as_str().expect("a lease").to_string();
    assert_eq!(opened["state"], "empty");
    call(
        "store_move",
        shell_origin(),
        Some(shell_origin()),
        json!({ "lease": lease, "step": { "commit": { "counts": { "records": {}, "journal": 0 } } } }),
    )
    .unwrap();
    let count = || {
        call(
            "store_read",
            shell_origin(),
            Some(shell_origin()),
            json!({ "lease": lease, "op": { "count": {} } }),
        )
        .unwrap()
        .deserialize::<Value>()
        .unwrap()
    };
    let before = count();
    assert_eq!(before, json!({ "records": {}, "journal": 0 }));
    // A second `store_open` in the page load is refused: no frame ends the kernel's lease.
    assert_eq!(
        call(
            "store_open",
            shell_origin(),
            Some(shell_origin()),
            json!({})
        )
        .unwrap_err()["code"],
        json!(store::STALE)
    );
    // A frame holding the shell's own lease is still refused, and writes nothing.
    let leased_write =
        json!({ "lease": lease, "puts": [{ "table": "t", "id": "frame", "value": "{}" }] });

    // The shell passes the ACL and the check, and the command answers.
    let shell = call(
        "mount_open",
        shell_origin(),
        Some(shell_origin()),
        json!({ "instance": "missing" }),
    );
    assert_eq!(shell.unwrap_err(), json!(INSTANCE_UNKNOWN));
    let model = call(
        "model_send",
        shell_origin(),
        Some(shell_origin()),
        json!({ "provider": "claude", "body": { "max_tokens": 1, "messages": [] }, "stream": 1 }),
    );
    assert_eq!(model.unwrap_err(), json!(PROVIDER_UNKNOWN));
    assert!(
        call(
            "model_cancel",
            shell_origin(),
            Some(shell_origin()),
            json!({ "stream": 1 })
        )
        .is_ok()
    );

    // `inbound_reply` from the shell passes, and with no endpoint serving does nothing and answers `null`, so a page
    // on a desktop with the endpoint off stops asking at once (10.8).
    for body in [
        json!({ "ready": true }),
        json!({ "id": 1, "message": { "jsonrpc": "2.0", "id": 1, "result": {} } }),
    ] {
        assert_eq!(
            call("inbound_reply", shell_origin(), Some(shell_origin()), body)
                .unwrap()
                .deserialize::<Value>()
                .unwrap(),
            json!(null)
        );
    }

    // The sandbox proxy frame: a local origin to Tauri, so its ACL admits the call, and the check refuses it.
    assert_eq!(
        call(
            "store_write",
            sandbox_origin(),
            Some(sandbox_origin()),
            leased_write.clone()
        )
        .unwrap_err(),
        json!(ORIGIN_REFUSED)
    );
    for (command, body) in &commands {
        assert_eq!(
            call(
                command,
                sandbox_origin(),
                Some(sandbox_origin()),
                body.clone()
            )
            .unwrap_err(),
            json!(ORIGIN_REFUSED),
            "{command} from the sandbox"
        );
    }

    // The opaque view frame's `null`, a missing `Origin`, and another site's header on the shell's URL: each
    // refused by the check.
    for origin in [Some("null"), None, Some("https://example.com")] {
        assert_eq!(
            call("store_write", shell_origin(), origin, leased_write.clone()).unwrap_err(),
            json!(ORIGIN_REFUSED)
        );
        for (command, body) in &commands {
            assert_eq!(
                call(command, shell_origin(), origin, body.clone()).unwrap_err(),
                json!(ORIGIN_REFUSED),
                "{command} with Origin {origin:?}"
            );
        }
    }

    // By effect: nothing a frame sent reached the file.
    assert_eq!(count(), before);

    // `tauri-plugin-updater` is registered for Rust-only updates (10.6), with zero JavaScript permissions in
    // `capabilities/main.json`: even the main webview with the shell's origin is refused every updater command.
    for command in [
        "plugin:updater|check",
        "plugin:updater|download",
        "plugin:updater|install",
        "plugin:updater|download_and_install",
    ] {
        let err = call(command, shell_origin(), Some(shell_origin()), json!({})).unwrap_err();
        let text = err.to_string().to_ascii_lowercase();
        assert!(
            text.contains("not allowed") || text.contains("denied"),
            "expected ACL refusal for {command}, got: {text}"
        );
    }

    // `setup_open` rejects `host_setup_origin()`, unknown fields, and invalid sections from `main`.
    assert_eq!(
        call(
            "setup_open",
            host_setup_origin(),
            Some(host_setup_origin()),
            json!({ "section": "models" })
        )
        .unwrap_err(),
        json!(ORIGIN_REFUSED)
    );
    assert_eq!(
        call(
            "setup_open",
            shell_origin(),
            Some(shell_origin()),
            json!({ "section": "models", "path": "/etc/passwd" })
        )
        .unwrap_err(),
        json!("DESKTOP_SETUP_INPUT_INVALID")
    );
}

/// `file_save` (D275): what the person answers decides whether and where, one asking at a time, and a request that is no
/// file asks nothing.
#[test]
fn a_file_is_saved_only_where_the_person_says() {
    let folder = test_dir::test_dir();
    let place = folder.path().to_path_buf();
    let (asked, asking) = std::sync::mpsc::channel::<String>();
    let (answer, answers) = std::sync::mpsc::channel::<bool>();
    let answers = std::sync::Mutex::new(answers);
    let app = mock_builder()
        .register_uri_scheme_protocol("loam", |_, _| empty())
        .register_uri_scheme_protocol("loam-sandbox", |_, _| empty())
        .register_uri_scheme_protocol("loam-host", |_, _| empty())
        .invoke_handler(handler())
        .manage(FileSaves::choosing(move |name| {
            asked.send(name.into()).expect("the test listens");
            let saves = answers.lock().expect("one at a time").recv();
            saves.expect("the test answers").then(|| place.join(name))
        }))
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("a mock app");
    let webview = WebviewWindowBuilder::new(&app, MAIN, Default::default())
        .build()
        .expect("the main webview");
    let save = |name: Option<&str>, body: InvokeBody| {
        let mut headers = tauri::http::HeaderMap::new();
        headers.insert("Origin", shell_origin().parse().expect("a header value"));
        if let Some(name) = name {
            headers.insert(file_save::NAME_HEADER, name.parse().expect("a name"));
        }
        get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "file_save".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: shell_origin().parse().expect("a URL"),
                body,
                headers,
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|saved| saved.deserialize::<bool>().expect("whether it was saved"))
    };
    let list = || {
        std::fs::read_dir(folder.path())
            .expect("the folder")
            .count()
    };

    // No name, a name that is no text, and no bytes: none asks.
    for (name, body) in [
        (None, InvokeBody::Raw(b"x".to_vec())),
        (Some("%FF.txt"), InvokeBody::Raw(b"x".to_vec())),
        (Some("a.txt"), InvokeBody::Json(json!({ "bytes": [1] }))),
    ] {
        assert_eq!(save(name, body).unwrap_err(), json!(file_save::INVALID));
    }
    let large = InvokeBody::Raw(vec![0; file_save::MAX_FILE + 1]);
    assert_eq!(
        save(Some("a.txt"), large).unwrap_err(),
        json!(file_save::TOO_LARGE)
    );
    assert!(asking.try_recv().is_err());

    // The person is asked with the cleaned name. While they decide, a second save is refused and asks nothing.
    std::thread::scope(|scope| {
        let saving = scope.spawn(|| {
            save(
                Some("..%2FR%C3%A9sum%C3%A9%2025%25.pdf"),
                InvokeBody::Raw(b"%PDF".to_vec()),
            )
        });
        assert_eq!(asking.recv().expect("asked"), "_Résumé 25_.pdf");
        let second = save(Some("b.txt"), InvokeBody::Raw(b"b".to_vec()));
        assert_eq!(second.unwrap_err(), json!(file_save::BUSY));
        assert!(asking.try_recv().is_err());
        answer.send(true).expect("they choose");
        assert!(saving.join().expect("no panic").expect("saved"));
    });
    assert_eq!(
        std::fs::read(folder.path().join("_Résumé 25_.pdf")).expect("the file"),
        b"%PDF"
    );

    // They cancel: nothing is written, and the next save may ask again.
    answer.send(false).expect("they cancel");
    assert!(!save(Some("c.txt"), InvokeBody::Raw(b"c".to_vec())).expect("no failure"));
    assert_eq!(list(), 1);
    answer.send(true).expect("they choose");
    assert!(save(Some("empty.txt"), InvokeBody::Raw(Vec::new())).expect("saved"));
    assert_eq!(list(), 2);
}
