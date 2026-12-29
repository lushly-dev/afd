//! Loam's desktop host (phase 6 specification, section 10): the same `web` build in Tauri 2's webview, as a
//! personal shell. The Rust side serves the site over two custom protocols, keeps one window, builds the
//! menus, and carries mounted instances' messages over three commands, the copilot's model requests over two more
//! (phase 5 specification, 4.2), the kernel's answers to the inbound endpoint over a sixth (10.8), and the store file
//! over four more (10.5, `store`), the only IPC the webview is granted. `loam-desktop mcp` is the stdio bridge to that
//! endpoint (`bridge`); `loam-desktop store` copies the store file or names it (`store_backup`).
pub mod bridge;
pub mod connection;
pub mod desktop_state;
pub mod engine_run;
pub mod era;
pub mod file_save;
pub mod inbound;
pub mod js_json;
pub mod keychain;
pub mod logging;
pub mod materialize;
pub mod model_stream_guard;
pub mod models;
pub mod mounts;
pub mod notices_window;
pub mod notify;
pub mod plugin_archive;
pub mod plugin_manifest;
pub mod plugin_schema;
pub mod plugin_validate;
pub mod plugins;
pub mod plugins_cli;
pub mod plugins_engine;
pub mod plugins_error;
pub mod plugins_ops;
pub mod plugins_policy;
pub mod service;
pub mod setup_error;
pub mod setup_ipc;
pub mod setup_models;
pub mod setup_window;
pub mod site;
pub mod store;
pub mod store_backup;
pub mod store_ipc;
pub mod store_json;
pub mod store_query;
pub mod unreadable;
pub mod updater;

use models::{Emit, Models};
use mounts::{Mounts, Notify};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{
    AppHandle, Manager, RunEvent, Runtime, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

/// The one webview the capability file names.
pub const MAIN: &str = "main";

/// Stderr signal emitted once startup setup completes with the inbound MCP endpoint disabled (#3841),
/// so suites without WebDriver (such as macOS WKWebView) wait on setup completion rather than a fixed delay.
pub const INBOUND_DISABLED_SIGNAL: &str =
    "loam-desktop: inbound endpoint disabled; nothing is served inbound";

/// Tests and a deployer's second profile point the app at another data directory; nothing in the webview
/// can set it.
pub(crate) const DATA_DIRECTORY: &str = "LOAM_DESKTOP_DATA_DIR";

/// The served site behind an `RwLock` so managed-mode updates swap `Site` (including `frame-src`)
/// without restarting the host or re-registering protocols (phase 5 no-terminal amendment, 9.2).
pub struct SiteState(std::sync::RwLock<Arc<site::Site>>);

impl SiteState {
    pub fn new(site: site::Site) -> Self {
        Self(std::sync::RwLock::new(Arc::new(site)))
    }

    pub fn current(&self) -> Arc<site::Site> {
        self.0
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn swap(&self, site: site::Site) {
        *self
            .0
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(site);
    }
}

/// Mode resolved at startup (phase 5 no-terminal amendment, 9.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupMode {
    /// Host-managed deployment: signed shell from `EmbeddedAssets`, `deployment.json` + `apps/*`
    /// from `<app data>/site/` (or fresh empty bundled shell before the first commit).
    Managed,
    /// Developer-managed deployment (`loam deployment write --host desktop`): `<app data>/site/`,
    /// `mounts.json`, and `models.json` served untouched.
    Cli,
    /// Managed mode failed closed (`DESKTOP_STATE_PERMISSIONS`, `DESKTOP_STATE_INVALID`, or
    /// `DESKTOP_MATERIALIZE_FAILED`): no plugins, mounts, models, or inbound endpoint served.
    FailedClosed(&'static str),
}

/// Prepared startup state before opening the `main` window.
pub struct StartupResult {
    pub mode: StartupMode,
    pub site: site::Site,
    pub mounts: Result<Vec<mounts::Access>, &'static str>,
    pub models: Result<Vec<models::Provider>, &'static str>,
    pub inbound: bool,
    /// True when managed-mode startup reconciled one or more generated artifacts against
    /// committed `desktop-state.json`.
    pub reconciled: bool,
    /// The plugins left out because their manifests can't be read (#5670).
    pub unreadable: Vec<unreadable::Unreadable>,
    /// Of those, the ones whose engine could not be confirmed stopped.
    pub engines_may_be_running: Vec<String>,
}

fn cli_startup(data: &std::path::Path, bundled: site::Lookup) -> StartupResult {
    let site = site::Site::choose(&data.join("site"), bundled);
    let deployed = mounts::read_deployed(&data.join("mounts.json"));
    if let Err(code) = &deployed {
        eprintln!("loam-desktop: mounts.json refused ({code}); no instance is mounted");
    }
    let inbound = deployed.as_ref().is_ok_and(|deployed| deployed.inbound);
    let providers = models::read(&data.join("models.json"));
    if let Err(code) = &providers {
        eprintln!("loam-desktop: models.json refused ({code}); no model provider is configured");
    }
    StartupResult {
        mode: StartupMode::Cli,
        site,
        mounts: deployed.map(|deployed| deployed.mounts),
        models: providers,
        inbound,
        reconciled: false,
        unreadable: Vec::new(),
        engines_may_be_running: Vec::new(),
    }
}

fn fail_closed_startup(code: &'static str, bundled: site::Lookup) -> StartupResult {
    eprintln!(
        "loam-desktop: desktop-state startup refused ({code}); failing closed with no plugins or providers"
    );
    StartupResult {
        mode: StartupMode::FailedClosed(code),
        site: site::Site::Bundled(bundled),
        mounts: Err(code),
        models: Err(code),
        inbound: false,
        reconciled: false,
        unreadable: Vec::new(),
        engines_may_be_running: Vec::new(),
    }
}

/// Resolves `managed` vs `cli` mode at startup, acquires `<app data>/desktop-state.lock` around
/// managed-mode orphan sweeping and reconciliation against committed `desktop-state.json`, and
/// fails closed on permission or validation errors before `main` opens (amendment 9.1 & 9.2).
pub fn startup_prepare(
    data: &std::path::Path,
    profile: &materialize::Profile,
    shell_build: &str,
    bundled: site::Lookup,
) -> StartupResult {
    // Fast pre-check for `cli` mode so developer deployments are left completely untouched
    // (no `desktop-state.lock` created and no files swept). Uses `symlink_metadata` so a dangling
    // symlink at `desktop-state.json` is NOT treated as absent and fails closed below.
    let state_path = data.join(desktop_state::FILE);
    let state_absent = matches!(
        std::fs::symlink_metadata(&state_path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    );
    if state_absent && data.join("site").join("index.html").is_file() {
        return cli_startup(data, bundled);
    }

    // Refuse a non-owner-only `desktop-state.json` immediately before touching disk (even if `data`
    // is read-only).
    if matches!(desktop_state::read(data), Err(desktop_state::PERMISSIONS)) {
        return fail_closed_startup(desktop_state::PERMISSIONS, bundled);
    }

    let _lock = match desktop_state::StateLock::acquire(data) {
        Ok(lock) => lock,
        Err(code) => return fail_closed_startup(code, bundled),
    };

    match desktop_state::mode(data) {
        Ok(desktop_state::Mode::Cli) => {
            drop(_lock);
            cli_startup(data, bundled)
        }
        Err(code) => fail_closed_startup(code, bundled),
        Ok(desktop_state::Mode::Managed(None)) => {
            if let Err(code) = desktop_state::sweep_orphans(data) {
                return fail_closed_startup(code, bundled);
            }
            StartupResult {
                mode: StartupMode::Managed,
                site: site::Site::Bundled(bundled),
                mounts: Ok(Vec::new()),
                models: Ok(Vec::new()),
                inbound: false,
                reconciled: false,
                unreadable: Vec::new(),
                engines_may_be_running: Vec::new(),
            }
        }
        Ok(desktop_state::Mode::Managed(Some(mut state))) => {
            if let Err(code) = desktop_state::sweep_orphans(data) {
                return fail_closed_startup(code, bundled);
            }
            // First, so nothing below starts or runs the engine of a plugin whose manifest can't be read (#5670).
            let custom_dir = keychain::custom_data_dir();
            let engines_may_be_running =
                unreadable::retire_engines(data, &state, custom_dir.as_deref());
            // Retry any pending token revocations automatically on startup (amendment 7.4)
            // and rotate plugin stderr logs / refresh Windows HKCU Run paths (6.1 & 6.2).
            if !state.pending_revocations.is_empty() {
                plugins::retry_pending_revocations_under_lock(data, &mut state);
            }
            service::reconcile_startup_services(data, &state, custom_dir.as_deref());
            let (built, reconciled) =
                match materialize::reconcile(data, &state, profile, shell_build) {
                    Ok(outcome) => outcome,
                    Err(code) => return fail_closed_startup(code, bundled),
                };
            for unreadable::Unreadable { id, reason } in &built.unreadable {
                eprintln!(
                    "loam-desktop: plugin {id} is left out: {reason}; its saved record and data are kept"
                );
                if engines_may_be_running.contains(id) {
                    eprintln!(
                        "loam-desktop: plugin {id}'s engine could not be confirmed stopped; it may still be running"
                    );
                }
            }
            let site = match site::Site::try_managed(&data.join("site"), bundled, built.frame_src) {
                Ok(site) => site,
                Err(bundled) => return fail_closed_startup(materialize::FAILED, bundled),
            };
            let deployed = mounts::read_deployed(&data.join("mounts.json"));
            if let Err(code) = &deployed {
                eprintln!("loam-desktop: mounts.json refused ({code}); no instance is mounted");
            }
            let inbound = deployed.as_ref().is_ok_and(|deployed| deployed.inbound);
            let providers = models::read(&data.join("models.json"));
            if let Err(code) = &providers {
                eprintln!(
                    "loam-desktop: models.json refused ({code}); no model provider is configured"
                );
            }
            StartupResult {
                mode: StartupMode::Managed,
                site,
                mounts: deployed.map(|deployed| deployed.mounts),
                models: providers,
                inbound,
                reconciled,
                unreadable: built.unreadable,
                engines_may_be_running,
            }
        }
    }
}

fn data_directory<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    std::env::var_os(DATA_DIRECTORY)
        .map(PathBuf::from)
        .or_else(|| app.path().app_data_dir().ok())
        .expect("an app data directory")
}

/// A command's refusal of a caller that is not the shell (phase 6 specification, 10.2, as amended by the
/// coordinator on 2026-11-16): a bare code, as every refusal over IPC is.
pub const ORIGIN_REFUSED: &str = "DESKTOP_ORIGIN_REFUSED";

/// Who may call: the main webview, by its label, as the capability file says; and, as extra defence, only a
/// request whose `Origin` is the shell's. Tauri counts every registered custom scheme as a local origin, the
/// sandbox's included, and on WebView2 its IPC script is in every frame, so neither the capability nor the
/// label tells the proxy frame from the shell. On the IPC fetch the browser sets `Origin`, which a page cannot
/// forge, and Tauri's own ACL reads the same header. On Tauri's message fallback the headers are the caller's,
/// so there this check proves nothing. That path is guarded per engine, as P6-D4 measures with a forged
/// `Origin`: on WebView2 wry hears only the top-level document's messages, though every frame has Tauri's IPC
/// script and its invoke key; on WebKitGTK and macOS WKWebView a frame can post to wry's `ipc` handler, but Tauri
/// gives its script and key to the main frame alone, so the key check drops it. Each engine so has one barrier:
/// on WebView2 a frame can read the key from its own IPC fetch's headers. A missing `Origin` is refused; the shell's fetch is allowed by its policy, so it does not fall back, but after a
/// failed fetch Tauri keeps using the fallback for the page's life, and the shell's calls are refused until a
/// reload.
pub(crate) fn from_shell<R: Runtime>(
    webview: &tauri::Webview<R>,
    request: &tauri::ipc::Request<'_>,
) -> Result<(), String> {
    if webview.label() != MAIN {
        return Err(mounts::UNREACHABLE.into());
    }
    let origin = request
        .headers()
        .get("Origin")
        .and_then(|value| value.to_str().ok());
    if origin == Some(site::shell_origin()) {
        Ok(())
    } else {
        Err(ORIGIN_REFUSED.into())
    }
}

/// Where a server's notification goes: one fixed statement in the main webview (`notify`).
fn notifier<R: Runtime>(app: AppHandle<R>) -> Notify {
    Arc::new(
        move |handle, message: Value| match notify::script(handle, &message) {
            Some(script) => {
                if let Some(window) = app.get_webview_window(MAIN) {
                    let _ = window.eval(script);
                }
            }
            // The message's words stay out of the log: a server chose them.
            None => eprintln!(
                "loam-desktop: dropped a notification from mount handle {handle}: over 1 MiB"
            ),
        },
    )
}

/// Where a model stream's events go: one fixed statement per event in the main webview (`models::event_script`).
fn emitter<R: Runtime>(app: AppHandle<R>) -> Emit {
    Arc::new(move |detail: Value| {
        if let Some(window) = app.get_webview_window(MAIN) {
            let _ = window.eval(models::event_script(&detail));
        }
    })
}

/// The 12 `main` commands (`mount_*`, `model_*`, `inbound_reply`, `setup_open`, `store_*`, `file_save`) and the 13
/// `host-setup` commands (`setup_*`, granted exclusively in `capabilities/host-setup.json`).
pub fn handler<R: Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        mount_open,
        mount_send,
        mount_close,
        model_send,
        model_cancel,
        inbound_reply,
        store_ipc::store_open,
        store_ipc::store_read,
        store_ipc::store_write,
        store_ipc::store_move,
        file_save::file_save,
        setup_ipc::setup_open,
        setup_ipc::setup_state_get,
        setup_ipc::setup_plugin_pick,
        setup_ipc::setup_plugin_inspect_bundled,
        setup_ipc::setup_plugin_cancel,
        setup_ipc::setup_plugin_confirm,
        setup_ipc::setup_plugin_uninstall,
        setup_ipc::setup_plugin_retry_revocation,
        setup_ipc::setup_plugin_rotate_token,
        setup_ipc::setup_plugin_service_action,
        setup_ipc::setup_model_save,
        setup_ipc::setup_model_remove,
        setup_ipc::setup_model_set_default,
        setup_ipc::setup_apply_reload
    ]
}

/// The inbound endpoint while it serves (10.8): its state, and the switch that stops its listener. `None` when the
/// deployer turned it off, `mounts.json` was missing or refused, or `inbound.json` could not be made owner-only.
#[derive(Default)]
pub struct InboundState(
    std::sync::Mutex<Option<(Arc<inbound::Inbound>, tokio::sync::watch::Sender<bool>)>>,
);

impl InboundState {
    /// A state serving `endpoint`, as the app's start makes one: for the IPC tests on Tauri's mock runtime.
    #[doc(hidden)]
    pub fn serving(endpoint: Arc<inbound::Inbound>) -> Self {
        let (stop, _) = tokio::sync::watch::channel(false);
        Self(std::sync::Mutex::new(Some((endpoint, stop))))
    }

    fn get(&self) -> Option<Arc<inbound::Inbound>> {
        self.0
            .lock()
            .expect("inbound state")
            .as_ref()
            .map(|(inbound, _)| inbound.clone())
    }

    /// Stops the listener and deletes `inbound.json`: the window closed, or the app is exiting.
    fn stop(&self, data: &std::path::Path) {
        if let Some((_, stop)) = self.0.lock().expect("inbound state").take() {
            let _ = stop.send(true);
            connection::remove(data);
        }
    }
}

/// The data directory, for exit clean-up and setup commands.
pub struct DataDirectory(pub PathBuf);

/// Binds `127.0.0.1` on a free port, writes `inbound.json` owner-only with a new token, and serves until stopped. Any
/// failure serves nothing and says why without the token.
pub(crate) fn start_inbound<R: Runtime>(
    app: &AppHandle<R>,
    data: &std::path::Path,
) -> Option<(Arc<inbound::Inbound>, tokio::sync::watch::Sender<bool>)> {
    let listener = match std::net::TcpListener::bind(("127.0.0.1", 0)).and_then(|listener| {
        listener.set_nonblocking(true)?;
        Ok(listener)
    }) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!(
                "loam-desktop: the inbound endpoint could not listen ({error}); nothing is served inbound"
            );
            return None;
        }
    };
    let port = listener.local_addr().ok()?.port();
    let token = inbound::token();
    if let Err(code) = connection::write(data, &connection::Connection::new(port, token.clone())) {
        eprintln!(
            "loam-desktop: inbound.json could not be made owner-only ({code}); nothing is served inbound"
        );
        return None;
    }
    let handle = app.clone();
    let deliver: inbound::Deliver = Arc::new(move |statement| {
        if let Some(window) = handle.get_webview_window(MAIN) {
            let _ = window.eval(statement);
        }
    });
    let endpoint = inbound::Inbound::new(port, &token, deliver);
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let serving = endpoint.clone();
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => inbound::serve(listener, serving, stopped).await,
            Err(_) => eprintln!(
                "loam-desktop: the inbound endpoint could not listen; nothing is served inbound"
            ),
        }
    });
    Some((endpoint, stop))
}

#[tauri::command]
async fn mount_open<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    mounts: State<'_, Arc<Mounts>>,
    instance: String,
) -> Result<u64, String> {
    from_shell(&webview, &request)?;
    mounts
        .open(&instance, notifier(app))
        .await
        .map_err(String::from)
}

#[tauri::command]
async fn mount_send<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    mounts: State<'_, Arc<Mounts>>,
    handle: u64,
    message: Value,
) -> Result<Value, String> {
    from_shell(&webview, &request)?;
    mounts
        .send(handle, message, notifier(app))
        .await
        .map_err(String::from)
}

#[tauri::command]
async fn mount_close<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    mounts: State<'_, Arc<Mounts>>,
    handle: u64,
) -> Result<(), String> {
    from_shell(&webview, &request)?;
    mounts.close(handle).await.map_err(String::from)
}

/// `model_send` (phase 5 specification, 4.2): a provider id from `models.json`, a body the kind's allow-list
/// admits, and the stream id the page listens on; the Rust host builds the request, and the answer arrives as
/// `loam:model` events. The id back at once.
#[tauri::command]
async fn model_send<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    models: State<'_, Arc<Models>>,
    provider: String,
    body: Value,
    stream: u64,
) -> Result<u64, String> {
    from_shell(&webview, &request)?;
    models
        .send(&provider, body, stream, emitter(app))
        .await
        .map_err(String::from)
}

/// `model_cancel`: the stream's request is dropped.
#[tauri::command]
async fn model_cancel<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    models: State<'_, Arc<Models>>,
    stream: u64,
) -> Result<(), String> {
    from_shell(&webview, &request)?;
    models.cancel(stream).await;
    Ok(())
}

/// `inbound_reply` (10.8): the kernel's answer to a request the Rust host issued, `{ id, message }`, or `{ ready: true }`
/// once stage B has loaded, answered `false` when it is refused (a page load under way), so the page asks again. An
/// answer is `true` only when it reached a request still waiting: an id the host did not issue, or one already
/// answered, does nothing and answers `false`. With no endpoint, `null`: there is nothing to wait for, and the page
/// says nothing of agents outside Loam (#5745).
#[tauri::command]
async fn inbound_reply<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    inbound: State<'_, InboundState>,
    id: Option<u64>,
    message: Option<Value>,
    ready: Option<bool>,
) -> Result<Option<bool>, String> {
    from_shell(&webview, &request)?;
    // With no endpoint there is nothing to be ready for: `null`, so the page stops asking.
    let Some(endpoint) = inbound.get() else {
        return Ok(None);
    };
    if ready == Some(true) {
        // `false` while a page load is under way: the page asks again (10.8).
        return Ok(Some(endpoint.set_ready()));
    }
    // `true` only when the answer reached a request still waiting: an id the host did not issue, one already
    // answered, or a call with neither field does nothing and says so (10.8).
    Ok(Some(match (id, message) {
        (Some(id), Some(message)) => endpoint.reply(id, &message),
        _ => false,
    }))
}

/// "Command palette" answers as Mod+K does, through the shell's own `openPalette`, which calls `palette-open`. A
/// script-made key would not do: the shell turns only a person's own key presses into calls (phase 4 specification,
/// 8.3, step 7's R6). Fixed text, with nothing formatted into it.
fn palette_script() -> &'static str {
    "document.querySelector('loam-shell')?.openPalette()"
}

/// "Reload". The address follows the shell's state on every platform (path on WebView2, URL fragment on
/// `loam:` documents on macOS and Linux, #3863), so `location.reload()` restores the current state. Fixed text.
fn reload_script() -> &'static str {
    "location.reload()"
}

fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let palette = MenuItem::with_id(app, "palette", "Command palette", true, Some("CmdOrCtrl+K"))?;
    let reload = MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?;
    let plugins = MenuItem::with_id(app, "setup-plugins", "Plugins…", true, None::<&str>)?;
    let models = MenuItem::with_id(app, "setup-models", "Copilot Models…", true, None::<&str>)?;
    let notices = MenuItem::with_id(
        app,
        "about-notices",
        "About & Third-Party Notices…",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, Some("CmdOrCtrl+Q"))?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let loam = Submenu::with_items(
        app,
        "Loam",
        true,
        &[
            &palette, &reload, &sep1, &plugins, &models, &sep2, &notices, &sep3, &quit,
        ],
    )?;
    #[cfg(target_os = "macos")]
    {
        let edit = Submenu::with_items(
            app,
            "Edit",
            true,
            &[
                &PredefinedMenuItem::undo(app, None)?,
                &PredefinedMenuItem::redo(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::cut(app, None)?,
                &PredefinedMenuItem::copy(app, None)?,
                &PredefinedMenuItem::paste(app, None)?,
                &PredefinedMenuItem::select_all(app, None)?,
            ],
        )?;
        Menu::with_items(app, &[&loam, &edit])
    }
    #[cfg(not(target_os = "macos"))]
    Menu::with_items(app, &[&loam])
}

/// D34's scoped-registry polyfill, run before any of the page's scripts (D174, #2793), so it is in place before the
/// chrome and Violet define their elements. Only in the top frame, where the webview has no scoped custom element
/// registries (WebKitGTK 2.52); WebView2 and WKWebView skip it. WebKitGTK and WKWebView add it to the main frame
/// alone, but WebView2 adds it to every frame, so the script itself returns in a frame (the sandbox's and a view's).
/// It sets the flag the chrome's `support-floor.ts` and `loam-mount` read; once it runs, fast-element's
/// `supportsScopedRegistries()` answers true, so `ensureScopedRegistrySupport()` loads nothing more.
const SCOPED_REGISTRY_POLYFILL: &str =
    include_str!(concat!(env!("OUT_DIR"), "/scoped-registry-polyfill.js"));

fn scoped_registry_script() -> String {
    // An install-less build has no polyfill: then nothing runs, and nothing claims it did.
    if SCOPED_REGISTRY_POLYFILL.is_empty() {
        return String::new();
    }
    format!(
        "(() => {{ if (window !== window.top) return; try {{ const registry = new CustomElementRegistry(); \
         const root = document.createElement('div').attachShadow({{ mode: 'open', customElementRegistry: registry }}); \
         if (root.customElementRegistry === registry) return; }} catch {{}} \
         {SCOPED_REGISTRY_POLYFILL}\n; globalThis.__scopedRegistryPolyfillApplied = true; }})();"
    )
}

/// What may load in the main window: the shell's own origin. WebView2 asks only of the main frame; WebKitGTK
/// asks of every frame too, so there the sandbox's origin and a view's `srcdoc` document are admitted as well,
/// which only the shell's own code could load at the top (a frame has no `allow-top-navigation`).
fn may_navigate(url: &tauri::Url) -> bool {
    let here = format!("{}://{}", url.scheme(), url.host_str().unwrap_or(""));
    let origin = url.port().is_none().then_some(here.as_str());
    if origin == Some(site::shell_origin()) {
        return true;
    }
    cfg!(not(windows))
        && (origin == Some(site::sandbox_origin())
            || matches!(url.as_str(), "about:srcdoc" | "about:blank"))
}

/// Shares a Tauri [`tauri::Assets`] provider between the Tauri context and `site::Site` so
/// `Site::Bundled` and `Site::Managed` resolve exact keys via [`tauri::Assets::get`], which
/// decompresses Brotli-encoded `EmbeddedAssets` and never falls back to `index.html`.
struct SharedAssets<R: Runtime>(Arc<dyn tauri::Assets<R>>);

impl<R: Runtime> tauri::Assets<R> for SharedAssets<R> {
    fn setup(&self, app: &tauri::App<R>) {
        self.0.setup(app);
    }

    fn get(&self, key: &tauri::utils::assets::AssetKey) -> Option<std::borrow::Cow<'_, [u8]>> {
        self.0.get(key)
    }

    fn iter(&self) -> Box<tauri::utils::assets::AssetsIter<'_>> {
        self.0.iter()
    }

    fn csp_hashes(
        &self,
        html_path: &tauri::utils::assets::AssetKey,
    ) -> Box<dyn Iterator<Item = tauri::utils::assets::CspHash<'_>> + '_> {
        self.0.csp_hashes(html_path)
    }
}

struct EmptyAssets;

impl<R: Runtime> tauri::Assets<R> for EmptyAssets {
    fn get(&self, _key: &tauri::utils::assets::AssetKey) -> Option<std::borrow::Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<tauri::utils::assets::AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(
        &self,
        _html_path: &tauri::utils::assets::AssetKey,
    ) -> Box<dyn Iterator<Item = tauri::utils::assets::CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

/// Extracts a shared [`tauri::Assets`] handle from `context` while keeping the exact same assets
/// installed on `context`.
pub fn share_context_assets<R: Runtime>(
    context: &mut tauri::Context<R>,
) -> Arc<dyn tauri::Assets<R>> {
    let original = context.set_assets(Box::new(EmptyAssets));
    let shared: Arc<dyn tauri::Assets<R>> = Arc::from(original);
    context.set_assets(Box::new(SharedAssets(shared.clone())));
    shared
}

/// Builds a [`site::Lookup`] backed by exact-key [`tauri::Assets::get`], decompressing embedded
/// assets (Brotli) without SPA fallback.
pub fn bundled_lookup<R: Runtime>(assets: Arc<dyn tauri::Assets<R>>) -> site::Lookup {
    Box::new(move |path| {
        let key = tauri::utils::assets::AssetKey::from(path);
        assets.get(&key).map(|bytes| bytes.into_owned())
    })
}

pub fn run() {
    logging::init();
    let mut context = tauri::generate_context!();
    let embedded_assets = share_context_assets(&mut context);
    let app = tauri::Builder::default()
        // First, so a second launch exits before it opens anything, and the first window comes forward.
        .plugin(tauri_plugin_single_instance::init(|app, arguments, cwd| {
            let cwd_path = PathBuf::from(cwd);
            if let Some(plugin_path) =
                setup_window::first_plugin_arg(&arguments, Some(cwd_path.as_path()))
            {
                setup_ipc::handle_os_plugin_open(app, plugin_path);
                return;
            }
            if let Some(window) = app.get_webview_window(MAIN) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        // Rust-only signed updates (10.6): no `updater:*` permission is granted to the webview, and
        // `updater::start` stays off unless both `LOAM_UPDATER_PUBKEY` and `LOAM_UPDATER_ENDPOINT`
        // were set at build time.
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Async protocol handlers move `canonicalize` + disk reads off the UI thread so WebView2's parallel
        // module fetches (and Windows real-time file scans) execute concurrently (#1396).
        .register_asynchronous_uri_scheme_protocol("loam", |context, request, responder| {
            let site = context.app_handle().state::<SiteState>().current();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(site::serve(&site, false, &request));
            });
        })
        .register_asynchronous_uri_scheme_protocol("loam-sandbox", |context, request, responder| {
            let site = context.app_handle().state::<SiteState>().current();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(site::serve(&site, true, &request));
            });
        })
        .register_asynchronous_uri_scheme_protocol("loam-host", |_context, request, responder| {
            responder.respond(setup_window::serve_host_setup(&request));
        })
        .register_asynchronous_uri_scheme_protocol("loam-notices", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let dir = notices_window::notices_directory(&app);
                let pkg = app.package_info();
                let product = app.config().product_name.as_deref().unwrap_or(&pkg.name);
                let version = pkg.version.to_string();
                responder.respond(notices_window::serve_notices(
                    dir.as_deref(),
                    product,
                    &version,
                    &request,
                ));
            });
        })
        .invoke_handler(handler())
        .setup(move |app| {
            let handle = app.handle().clone();
            let data = data_directory(&handle);
            // The store's lock first (10.5), after the single-instance plugin, so a process that loses it sweeps,
            // reconciles and writes nothing, serves no inbound endpoint and checks for no update: it serves only the
            // bundled shell, whose `store_open` answers `DESKTOP_STORE_LOCKED`.
            let store_dir = store_ipc::store_directory(&handle);
            let data_dir_set = std::env::var_os(DATA_DIRECTORY).is_some();
            let shared_webview_store = store_backup::shared_webview_store(data_dir_set);
            let lock = store::StoreLock::acquire(&store_dir);
            let store = match &lock {
                Ok(_) => store::start(&store_dir, true, shared_webview_store),
                Err(code) => store::StoreHandle::failed(code),
            };
            let locked = lock.is_err();
            app.manage(store_ipc::StoreLockState(std::sync::Mutex::new(lock.ok())));
            app.manage(Arc::new(store));
            let assets_for_factory = embedded_assets.clone();
            let bundled_factory: Arc<dyn Fn() -> site::Lookup + Send + Sync> =
                Arc::new(move || bundled_lookup(assets_for_factory.clone()));
            let bundled = bundled_factory();
            let custom_dir = keychain::custom_data_dir();
            let mount_keychain = keychain::mount_service(custom_dir.as_deref());
            let profile = materialize::Profile {
                sandbox_origin: site::sandbox_origin(),
                mount_keychain: &mount_keychain,
            };
            let startup = if locked {
                eprintln!(
                    "loam-desktop: store.lock is held by another process; serving only the shell"
                );
                store_ipc::locked_startup(bundled)
            } else {
                // Sweep any stale ephemeral `host-setup` and `notices` webview directories from prior runs.
                setup_window::sweep_setup_webview_dirs(&data);
                notices_window::sweep_notices_webview_dirs(&data);
                startup_prepare(&data, &profile, materialize::SHELL_BUILD_ID, bundled)
            };
            let failed_closed = match startup.mode {
                StartupMode::FailedClosed(code) => Some(code),
                _ => None,
            };
            app.manage(SiteState::new(startup.site));
            let inbound_on = startup.inbound;
            app.manage(Arc::new(Mounts::new(startup.mounts)));
            app.manage(InboundState::default());
            app.manage(file_save::FileSaves::for_app());
            app.manage(DataDirectory(data.clone()));
            app.manage(Arc::new(Models::new(startup.models)));
            let mut setup = setup_window::SetupState::new(bundled_factory, failed_closed);
            setup.engines_may_be_running = startup.engines_may_be_running;
            app.manage(Arc::new(setup));
            app.manage(Arc::new(notices_window::NoticesState::new()));
            app.set_menu(menu(&handle)?)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "palette" => {
                    if let Some(window) = app.get_webview_window(MAIN) {
                        let _ = window.eval(palette_script());
                    }
                }
                "reload" => {
                    if let Some(window) = app.get_webview_window(MAIN) {
                        let _ = window.eval(reload_script());
                    }
                }
                "setup-plugins" if !store_ipc::store_locked(app) => {
                    // Spawn off the menu event handler to avoid WebView2 synchronous-creation
                    // deadlocks on Windows (Tauri 2.12 WebviewWindowBuilder::new documented rule).
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        let _ = setup_window::open_or_focus_host_setup(
                            &handle,
                            setup_window::SetupSection::Plugins,
                        );
                    });
                }
                "setup-models" if !store_ipc::store_locked(app) => {
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        let _ = setup_window::open_or_focus_host_setup(
                            &handle,
                            setup_window::SetupSection::Models,
                        );
                    });
                }
                "about-notices" => {
                    // Spawn off the menu event handler to avoid WebView2 synchronous-creation deadlocks on Windows.
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        let _ = notices_window::open_or_focus_notices(&handle);
                    });
                }
                "quit" => app.exit(0),
                _ => {}
            });
            // `SIGTERM` (a logout, a shutdown, a test) exits as "Quit" does, so `inbound.json` is deleted and every child
            // stopped (10.8, 10.4), rather than the process ending with them behind it.
            #[cfg(unix)]
            {
                let quitting = handle.clone();
                tauri::async_runtime::spawn(async move {
                    use tokio::signal::unix::{SignalKind, signal};
                    if let Ok(mut terminate) = signal(SignalKind::terminate()) {
                        terminate.recv().await;
                        quitting.exit(0);
                    }
                });
            }
            // The listener starts with the window and stops when it closes (10.8); it answers `503` until the page
            // says it is ready, so starting it first loses no `ready`.
            if inbound_on {
                *app.state::<InboundState>().0.lock().expect("inbound state") =
                    start_inbound(&handle, &data);
            }
            if !locked {
                updater::start(&handle);
            }
            let url = format!("{}/", site::shell_origin())
                .parse()
                .expect("the shell's origin");
            let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::CustomProtocol(url))
                .title("Loam")
                .inner_size(1280.0, 800.0)
                .min_inner_size(360.0, 480.0)
                // IndexedDB and the rest of the webview's profile live beside the site, per data directory.
                .data_directory(data.join("webview"));
            // WKWebView ignores `data_directory`: from macOS 14, a store per data directory when one is set (10.5).
            #[cfg(target_os = "macos")]
            let builder = if data_dir_set && !shared_webview_store {
                builder.data_store_identifier(store_backup::data_store_identifier(&data))
            } else {
                builder
            };
            builder
                .on_navigation(may_navigate)
                .initialization_script(scoped_registry_script())
                // A reload or a navigation leaves the page that asked for each model stream: none outlives it (phase 5's
                // 4.2), so no late event of one reaches the next page.
                .on_page_load(|window, payload| {
                    let setup_state = window.state::<Arc<setup_window::SetupState>>();
                    if payload.event() == tauri::webview::PageLoadEvent::Started {
                        // The page load's lease ends: a reloading page's late writes never land (10.5).
                        window.state::<Arc<store::StoreHandle>>().page_started();
                        setup_state.note_main_load_started();
                        let models = window.state::<Arc<Models>>().inner().clone();
                        tauri::async_runtime::spawn(models::page_load_started(models));
                        // Not ready until the new page says so, and every waiting request answered `503` (10.8).
                        if let Some(endpoint) = window.state::<InboundState>().get() {
                            endpoint.page_started();
                        }
                    } else {
                        setup_state.note_main_load_finished();
                        if let Some(endpoint) = window.state::<InboundState>().get() {
                            endpoint.page_finished();
                        }
                    }
                })
                .build()?;
            if !inbound_on {
                eprintln!("{INBOUND_DISABLED_SIGNAL}");
            }
            // If launched with a `.loam-plugin` file argument, open `host-setup` and inspect it (§3.2).
            let launch_args: Vec<String> = std::env::args().collect();
            let launch_cwd = std::env::current_dir().ok();
            if let Some(plugin_path) =
                setup_window::first_plugin_arg(&launch_args, launch_cwd.as_deref())
                && !locked
            {
                setup_ipc::handle_os_plugin_open(&handle, plugin_path);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                let app = window.app_handle();
                if window.label() == setup_window::HOST_SETUP {
                    if let Some(setup_state) = app.try_state::<Arc<setup_window::SetupState>>() {
                        setup_state.on_host_setup_closed();
                    }
                } else if window.label() == notices_window::NOTICES_WINDOW {
                    if let Some(notices_state) =
                        app.try_state::<Arc<notices_window::NoticesState>>()
                    {
                        notices_state.on_notices_closed();
                    }
                } else if window.label() == MAIN {
                    if let Some(setup_window) = app.get_webview_window(setup_window::HOST_SETUP) {
                        let _ = setup_window.close();
                    }
                    if let Some(notices_window) =
                        app.get_webview_window(notices_window::NOTICES_WINDOW)
                    {
                        let _ = notices_window.close();
                    }
                    if let (Some(inbound), Some(data)) = (
                        app.try_state::<InboundState>(),
                        app.try_state::<DataDirectory>(),
                    ) {
                        inbound.stop(&data.0);
                    }
                }
            }
        })
        .build(context)
        .expect("Loam's desktop host");
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Opened { urls } = &event {
            for url in urls {
                if let Some(path) = setup_window::sanitize_macos_opened_url(url) {
                    setup_ipc::handle_os_plugin_open(app, path);
                    break;
                }
            }
        }
        if let RunEvent::Exit = event {
            if let Some(setup_state) = app.try_state::<Arc<setup_window::SetupState>>() {
                setup_state.on_host_setup_closed();
            }
            if let Some(notices_state) = app.try_state::<Arc<notices_window::NoticesState>>() {
                notices_state.on_notices_closed();
            }
            let holds_lock = app
                .try_state::<store_ipc::StoreLockState>()
                .is_some_and(|lock| lock.holds());
            if let (Some(inbound), Some(data)) = (
                app.try_state::<InboundState>(),
                app.try_state::<DataDirectory>(),
            ) {
                inbound.stop(&data.0);
                // Another process's `host-setup` and `notices` directories are its own: only the lock's holder sweeps them.
                if holds_lock {
                    setup_window::sweep_setup_webview_dirs(&data.0);
                    notices_window::sweep_notices_webview_dirs(&data.0);
                }
            }
            // The exit checkpoint (10.5): the WAL folded into the file, so a cleanly closed file is whole without it.
            if let Some(store) = app.try_state::<Arc<store::StoreHandle>>() {
                store.close();
            }
            let mounts = app.state::<Arc<Mounts>>().inner().clone();
            let models = app.state::<Arc<Models>>().inner().clone();
            tauri::async_runtime::block_on(async {
                models.cancel_all().await;
                mounts.close_all().await;
            });
        }
    });
}

/// A temporary directory for the crate's tests, made with mode `0755` on Unix, so the umask can
/// only narrow it and it is never group- or world-writable (#4051). The desktop refuses a data or
/// lock directory its group or others can write, so a test directory made with the default mode
/// under a umask of `0002` (`0775`) failed closed where CI's `0022` passed.
#[cfg(test)]
pub(crate) fn test_dir() -> tempfile::TempDir {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o755));
    }
    builder.tempdir().expect("test directory")
}

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;
