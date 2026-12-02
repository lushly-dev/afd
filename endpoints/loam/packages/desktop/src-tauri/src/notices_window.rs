//! Read-only in-app Third-Party Notices window (`notices`, `loam-notices` custom protocol; #3838).
//!
//! This window is intentionally absent from every capability file (`capabilities/main.json` and
//! `capabilities/host-setup.json`): it holds zero Tauri IPC permissions, serves only compiled-in viewer
//! assets plus bounded regular-file reads of the packaged notice files in `resource_dir()`, and renders
//! `RUST_STANDARD_LIBRARY_NOTICES.html` inside a `<iframe sandbox="">` with a strict sandbox CSP.
use serde_json::json;
use std::borrow::Cow;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::http::{Request, Response};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

/// The read-only notices window label (granted zero Tauri capabilities).
pub const NOTICES_WINDOW: &str = "notices";

/// Optional directory override for tests and developer runs (`LOAM_DESKTOP_NOTICES_DIR`).
pub const NOTICES_DIR_ENV: &str = "LOAM_DESKTOP_NOTICES_DIR";

/// Ephemeral webview profile directory prefix on Windows / Linux.
pub const NOTICES_EPHEMERAL_DIR_PREFIX: &str = ".notices-webview-";

/// Packaged notice file names in `resource_dir()`.
pub const THIRD_PARTY_NOTICES_FILE: &str = "THIRD_PARTY_NOTICES.txt";
pub const RUST_STD_NOTICES_FILE: &str = "RUST_STANDARD_LIBRARY_NOTICES.html";
pub const APPIMAGE_SYSTEM_NOTICES_FILE: &str = "APPIMAGE_SYSTEM_NOTICES.txt";

/// Upper bound on any single notice file read from disk (32 MiB).
pub const NOTICES_MAX_BYTES: usize = 32 * 1024 * 1024;

/// Strict HTTP Content-Security-Policy emitted for viewer assets.
pub const NOTICES_CSP_HEADER: &str = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Strict `<meta>` CSP subset present in `notices-viewer/index.html`.
pub const NOTICES_CSP_META: &str = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'";

/// Strict sandbox CSP for `RUST_STANDARD_LIBRARY_NOTICES.html` embedded in `<iframe sandbox="">`.
pub const RUST_STD_FRAME_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const INERT_POLICY: &str = "sandbox; default-src 'none'; frame-ancestors 'none'";

// Compiled-in static viewer assets ONLY — never loaded from `<app data>/site/` or `frontendDist`.
const INDEX_HTML: &[u8] = include_bytes!("../notices-viewer/index.html");
const NOTICES_CSS: &[u8] = include_bytes!("../notices-viewer/notices.css");
const NOTICES_JS: &[u8] = include_bytes!("../notices-viewer/notices.js");
const FONT_INTER_400: &[u8] = include_bytes!("../../../theme/fonts/inter-latin-400-normal.woff2");
const FONT_INTER_500: &[u8] = include_bytes!("../../../theme/fonts/inter-latin-500-normal.woff2");
const FONT_INTER_600: &[u8] = include_bytes!("../../../theme/fonts/inter-latin-600-normal.woff2");
const FONT_GROTESK_600: &[u8] =
    include_bytes!("../../../theme/fonts/space-grotesk-latin-600-normal.woff2");
const FONT_MONO_400: &[u8] =
    include_bytes!("../../../theme/fonts/ibm-plex-mono-latin-400-normal.woff2");
const FONT_MONO_500: &[u8] =
    include_bytes!("../../../theme/fonts/ibm-plex-mono-latin-500-normal.woff2");

/// The read-only notices window's origin, as Tauri serves `loam-notices` on each platform.
pub fn notices_origin() -> &'static str {
    if cfg!(windows) {
        "http://loam-notices.localhost"
    } else {
        "loam-notices://localhost"
    }
}

/// Shared managed state for serializing window creation and cleaning up the ephemeral webview
/// directory on Windows / Linux.
#[derive(Default)]
pub struct NoticesState {
    open_lock: Mutex<()>,
    ephemeral_dir: Mutex<Option<PathBuf>>,
}

impl NoticesState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the currently tracked ephemeral profile directory, if any (for tests).
    pub fn ephemeral_dir(&self) -> Option<PathBuf> {
        self.ephemeral_dir
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Removes the ephemeral webview directory when the notices window closes or the app exits.
    pub fn on_notices_closed(&self) {
        if let Some(dir) = self
            .ephemeral_dir
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

/// Removes any stale `.notices-webview-*` directories left behind by prior runs (startup & exit).
pub fn sweep_notices_webview_dirs(data: &Path) {
    let Ok(entries) = std::fs::read_dir(data) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name
            .to_string_lossy()
            .starts_with(NOTICES_EPHEMERAL_DIR_PREFIX)
        {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn create_ephemeral_webview_dir(data: &Path) -> Option<PathBuf> {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).ok()?;
    let mut hex = String::with_capacity(32);
    for b in nonce {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    let dir = data.join(format!("{NOTICES_EPHEMERAL_DIR_PREFIX}{hex}"));
    crate::connection::ensure_dir_owner_only(&dir).ok()?;
    Some(dir)
}

/// Navigation guard for `notices`: ONLY `notices_origin()` on `/`, `/index.html`, or the sandboxed
/// `/notices/rust-std.html` frame document.
pub fn may_navigate_notices(url: &tauri::Url) -> bool {
    let here = format!("{}://{}", url.scheme(), url.host_str().unwrap_or(""));
    let origin = url.port().is_none().then_some(here.as_str());
    origin == Some(notices_origin())
        && matches!(url.path(), "/" | "/index.html" | "/notices/rust-std.html")
}

/// Resolves the directory holding packaged notice files (`LOAM_DESKTOP_NOTICES_DIR`, else `resource_dir`).
pub fn notices_directory<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os(NOTICES_DIR_ENV)
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    app.path().resource_dir().ok()
}

fn is_allowed_notice_filename(filename: &str) -> bool {
    matches!(
        filename,
        THIRD_PARTY_NOTICES_FILE | RUST_STD_NOTICES_FILE | APPIMAGE_SYSTEM_NOTICES_FILE
    )
}

fn open_regular_notice_file(dir: &Path, filename: &str) -> Option<std::fs::File> {
    if !is_allowed_notice_filename(filename) {
        return None;
    }
    let path = dir.join(filename);
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_SHARE_READ: u32 = 0x1;
        const FILE_SHARE_DELETE: u32 = 0x4;
        options
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(&path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return None;
        }
    }
    if metadata.len() > NOTICES_MAX_BYTES as u64 {
        return None;
    }
    Some(file)
}

/// Reads an allowlisted notice file from `dir` without following symlinks and within `NOTICES_MAX_BYTES`.
pub fn read_regular_notice(dir: &Path, filename: &str) -> Option<Vec<u8>> {
    let file = open_regular_notice_file(dir, filename)?;
    let mut bytes = Vec::new();
    file.take(NOTICES_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > NOTICES_MAX_BYTES {
        return None;
    }
    Some(bytes)
}

fn regular_notice_exists(dir: Option<&Path>, filename: &str) -> bool {
    dir.and_then(|root| open_regular_notice_file(root, filename))
        .is_some()
}

fn not_found() -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(404)
        .header("Content-Security-Policy", INERT_POLICY)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(Cow::Borrowed(&[][..]))
        .expect("404 response")
}

/// Serves `loam-notices` requests: compiled-in viewer assets, `/meta.json`, and allowlisted packaged
/// notice files from `notices_dir`.
pub fn serve_notices(
    notices_dir: Option<&Path>,
    product: &str,
    version: &str,
    request: &Request<Vec<u8>>,
) -> Response<Cow<'static, [u8]>> {
    let method = request.method().as_str();
    if method != "GET" && method != "HEAD" {
        return not_found();
    }
    let path = request.uri().path();
    if path == "/meta.json" {
        let payload = json!({
            "product": product,
            "version": version,
            "files": {
                "thirdParty": regular_notice_exists(notices_dir, THIRD_PARTY_NOTICES_FILE),
                "rustStd": regular_notice_exists(notices_dir, RUST_STD_NOTICES_FILE),
                "appImage": regular_notice_exists(notices_dir, APPIMAGE_SYSTEM_NOTICES_FILE),
            }
        })
        .to_string()
        .into_bytes();
        let body = if method == "HEAD" {
            Cow::Borrowed(&[][..])
        } else {
            Cow::Owned(payload)
        };
        return Response::builder()
            .status(200)
            .header("Content-Type", "application/json; charset=utf-8")
            .header("Content-Security-Policy", INERT_POLICY)
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(body)
            .expect("notices meta response");
    }

    if let Some((filename, content_type, csp)) = match path {
        "/notices/third-party.txt" => Some((
            THIRD_PARTY_NOTICES_FILE,
            "text/plain; charset=utf-8",
            INERT_POLICY,
        )),
        "/notices/rust-std.html" => Some((
            RUST_STD_NOTICES_FILE,
            "text/html; charset=utf-8",
            RUST_STD_FRAME_CSP,
        )),
        "/notices/appimage-system.txt" => Some((
            APPIMAGE_SYSTEM_NOTICES_FILE,
            "text/plain; charset=utf-8",
            INERT_POLICY,
        )),
        _ => None,
    } {
        let Some(dir) = notices_dir else {
            return not_found();
        };
        let Some(bytes) = read_regular_notice(dir, filename) else {
            return not_found();
        };
        let body = if method == "HEAD" {
            Cow::Borrowed(&[][..])
        } else {
            Cow::Owned(bytes)
        };
        return Response::builder()
            .status(200)
            .header("Content-Type", content_type)
            .header("Content-Security-Policy", csp)
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(body)
            .expect("notices file response");
    }

    let (content_type, bytes): (&'static str, &'static [u8]) = match path {
        "/" | "/index.html" => ("text/html; charset=utf-8", INDEX_HTML),
        "/notices.css" => ("text/css; charset=utf-8", NOTICES_CSS),
        "/notices.js" => ("text/javascript; charset=utf-8", NOTICES_JS),
        "/fonts/inter-latin-400-normal.woff2" => ("font/woff2", FONT_INTER_400),
        "/fonts/inter-latin-500-normal.woff2" => ("font/woff2", FONT_INTER_500),
        "/fonts/inter-latin-600-normal.woff2" => ("font/woff2", FONT_INTER_600),
        "/fonts/space-grotesk-latin-600-normal.woff2" => ("font/woff2", FONT_GROTESK_600),
        "/fonts/ibm-plex-mono-latin-400-normal.woff2" => ("font/woff2", FONT_MONO_400),
        "/fonts/ibm-plex-mono-latin-500-normal.woff2" => ("font/woff2", FONT_MONO_500),
        _ => return not_found(),
    };
    let body = if method == "HEAD" {
        Cow::Borrowed(&[][..])
    } else {
        Cow::Borrowed(bytes)
    };
    Response::builder()
        .status(200)
        .header("Content-Type", content_type)
        .header("Content-Security-Policy", NOTICES_CSP_HEADER)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(body)
        .expect("notices asset response")
}

/// Opens or focuses the single read-only `notices` window. Serialized by `NoticesState::open_lock`
/// so two rapid menu activations never race on duplicate window labels or clobber `ephemeral_dir`.
pub fn open_or_focus_notices<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let notices_state = app.state::<Arc<NoticesState>>();
    let _open_guard = notices_state
        .open_lock
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if let Some(window) = app.get_webview_window(NOTICES_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let url: tauri::Url = format!("{}/", notices_origin())
        .parse()
        .expect("notices URL");
    #[cfg_attr(target_os = "macos", allow(unused_mut))]
    let mut builder =
        WebviewWindowBuilder::new(app, NOTICES_WINDOW, WebviewUrl::CustomProtocol(url))
            .title("About & Third-Party Notices")
            .inner_size(860.0, 680.0)
            .min_inner_size(480.0, 400.0)
            .incognito(true)
            .on_navigation(may_navigate_notices);

    #[cfg(not(target_os = "macos"))]
    let created_ephemeral = {
        let data_dir = app
            .try_state::<crate::DataDirectory>()
            .ok_or_else(|| tauri::Error::Io(std::io::Error::other("missing data directory")))?;
        let dir = create_ephemeral_webview_dir(&data_dir.0).ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other(
                "could not create ephemeral notices profile directory",
            ))
        })?;
        *notices_state
            .ephemeral_dir
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(dir.clone());
        builder = builder.data_directory(dir.clone());
        dir
    };

    let built = builder.build();
    #[cfg(not(target_os = "macos"))]
    if built.is_err() {
        let _ = std::fs::remove_dir_all(&created_ephemeral);
        let mut tracked = notices_state
            .ephemeral_dir
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if tracked.as_ref() == Some(&created_ephemeral) {
            *tracked = None;
        }
    }
    built?;
    Ok(())
}
