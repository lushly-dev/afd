//! The store file's IPC (phase 6 specification, 10.5): `store_open`, `store_read`, `store_write` and `store_move`, each
//! refusing any caller but the shell with `from_shell` before it reads its input, and what a start that lost
//! `store.lock` serves instead.
use crate::{StartupMode, StartupResult, from_shell, site, store};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Manager, Runtime, State};

/// `<store dir>` (10.5): `LOAM_DESKTOP_DATA_DIR` when set, else Tauri's `app_local_data_dir()`, which on Windows is
/// `%LOCALAPPDATA%`, not the Roaming `%APPDATA%` of `<app data>`. `store::store_dir` resolves the same before Tauri.
pub(crate) fn store_directory<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    std::env::var_os(crate::DATA_DIRECTORY)
        .map(PathBuf::from)
        .or_else(|| app.path().app_local_data_dir().ok())
        .map(|dir| std::path::absolute(&dir).unwrap_or(dir))
        .expect("an app local data directory")
}

/// One of the store's four commands (10.5): the shell alone (`from_shell`, before the input is read), then the request
/// as the webview sent it, answered on the store's thread. The refusal of another caller stays the bare
/// `DESKTOP_ORIGIN_REFUSED`; every other failure is `{ code, message }`, with `status` for local-db's codes.
async fn store_call<R: Runtime>(
    webview: &tauri::Webview<R>,
    request: &tauri::ipc::Request<'_>,
    store: &store::StoreHandle,
    command: store::Command,
) -> Result<Value, Value> {
    from_shell(webview, request).map_err(Value::String)?;
    let body = store::body_of(request).map_err(|error| error.to_value())?;
    store
        .call(command, body)
        .await
        .map_err(|error| error.to_value())
}

/// `store_open {}`: the page load's lease, once per page load, and what the host fixed at start (10.5).
#[tauri::command]
pub(crate) async fn store_open<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    store: State<'_, Arc<store::StoreHandle>>,
) -> Result<Value, Value> {
    store_call(&webview, &request, &store, store::Command::Open).await
}

/// `store_read { lease, op }`: a record, the pushed-down list, the snapshot, the counts, the journal or the health.
#[tauri::command]
pub(crate) async fn store_read<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    store: State<'_, Arc<store::StoreHandle>>,
) -> Result<Value, Value> {
    store_call(&webview, &request, &store, store::Command::Read).await
}

/// `store_write { lease, puts, removes, journal? }`: one transaction, or nothing.
#[tauri::command]
pub(crate) async fn store_write<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    store: State<'_, Arc<store::StoreHandle>>,
) -> Result<Value, Value> {
    store_call(&webview, &request, &store, store::Command::Write).await
}

/// `store_move { lease, step }`: the move from IndexedDB, and nothing else; closed once the file is `ready`.
#[tauri::command]
pub(crate) async fn store_move<R: Runtime>(
    webview: tauri::Webview<R>,
    request: tauri::ipc::Request<'_>,
    store: State<'_, Arc<store::StoreHandle>>,
) -> Result<Value, Value> {
    store_call(&webview, &request, &store, store::Command::Move).await
}

/// `store.lock`, held until the process ends, or `None` when another process holds it.
pub struct StoreLockState(pub std::sync::Mutex<Option<store::StoreLock>>);

impl StoreLockState {
    pub(crate) fn holds(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }
}

/// Whether this process lost `store.lock`: it opens no `host-setup` window, which would write another process's
/// state.
pub(crate) fn store_locked<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Arc<store::StoreHandle>>()
        .is_some_and(|store| store.failure() == Some(store::LOCKED))
}

/// A start that lost `store.lock` (10.5): the bundled shell alone, with no mount, model or inbound endpoint, and
/// nothing on disk read, swept or reconciled.
pub(crate) fn locked_startup(bundled: site::Lookup) -> StartupResult {
    StartupResult {
        mode: StartupMode::FailedClosed(store::LOCKED),
        site: site::Site::Bundled(bundled),
        mounts: Err(store::LOCKED),
        models: Err(store::LOCKED),
        inbound: false,
        reconciled: false,
        unreadable: Vec::new(),
        engines_may_be_running: Vec::new(),
    }
}
