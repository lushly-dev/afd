//! The `loam` and `loam-sandbox` custom protocols (phase 6 specification, 10.2). Both read one site: the
//! deployer's `<app data>/site` when it holds an `index.html`, else the empty shell bundled in the binary.
//! A path resolves with `canonicalize` inside the site's directory, so no path, encoded or through a
//! symbolic link, reaches `mounts.json` or anything else beside the site. The headers enforce Loam's fixed
//! desktop CSP ceiling (refusing any widened `<meta>` policy on disk and emitting the Rust-constructed
//! canonical desktop header plus `frame-ancestors 'none'`), keep the sandbox's pages framed only by the
//! shell, and serve every other file inert.
use percent_encoding::percent_decode_str;
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use tauri::http::{Request, Response};

/// The shell's origin, as Tauri serves a custom protocol on each platform.
pub fn shell_origin() -> &'static str {
    if cfg!(windows) {
        "http://loam.localhost"
    } else {
        "loam://localhost"
    }
}

/// The sandbox's origin: a second scheme, so a second origin (D62).
pub fn sandbox_origin() -> &'static str {
    if cfg!(windows) {
        "http://loam-sandbox.localhost"
    } else {
        "loam-sandbox://localhost"
    }
}

/// The copilot runtime's frame and its chunks, on the sandbox origin (phase 5 specification, 3.2).
const COPILOT_PATH: &str = "sandbox/copilot/";

/// The copilot frame's header policy (3.2): scripts only from the copilot's path on the sandbox origin, never
/// `'self'`, which matches nothing in an opaque-origin document on WebKitGTK; workers only from `blob:`; no
/// connection; framed only by the shell. A worker the frame starts inherits it.
pub fn copilot_policy() -> String {
    format!(
        "default-src 'none'; script-src {}/{COPILOT_PATH}; worker-src blob:; connect-src 'none'; frame-ancestors {}",
        sandbox_origin(),
        shell_origin()
    )
}

/// The renderer frame for worker views and its scripts, on the sandbox origin (phase 7 specification, 3.2).
const RENDERER_PATH: &str = "sandbox/renderer/";

/// The renderer frame's header policy (phase 7 specification, 3.2, D191), `rendererFramePolicy`'s on the desktop:
/// the copilot frame's, scripts only from the renderer's path, plus `data:` images and faces for the kit and the
/// shell's fonts, no frames, no form target and no `<base>`. No `style-src`: the kit styles itself through
/// constructable stylesheets. A worker the frame starts inherits it.
pub fn renderer_policy() -> String {
    format!(
        "default-src 'none'; script-src {}/{RENDERER_PATH}; worker-src blob:; connect-src 'none'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors {}",
        sandbox_origin(),
        shell_origin()
    )
}

const FRAME_ANCESTORS_NONE: &str = "frame-ancestors 'none'";
const INERT_POLICY: &str = "sandbox; default-src 'none'; frame-ancestors 'none'";

/// The bundled shell's files, by relative path.
pub type Lookup = Box<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;

/// Whether `relative` is a signed shell file served strictly from `EmbeddedAssets` in `managed` mode
/// (D168 amended; phase 5 no-terminal amendment, 3.1 & 9.2).
fn is_signed_shell_path(relative: &str) -> bool {
    relative == "index.html"
        || relative == "404.html"
        || relative.starts_with("assets/")
        || relative.starts_with("sandbox/")
}

/// Whether `frame_src` is admitted by Loam's fixed desktop CSP ceiling: `'none'` or `sandbox_origin()`.
fn frame_src_allowed(frame_src: &str) -> bool {
    frame_src == "'none'" || frame_src == sandbox_origin()
}

/// A trusted directory handle for `Site::Managed` disk reads (`deployment.json` and `apps/*`).
/// On Unix, holds an open `O_DIRECTORY | O_CLOEXEC` file descriptor so every lookup traverses
/// segment-by-segment with `openat(..., O_NOFOLLOW)` and reads directly from the validated file
/// handle with zero pathname re-resolution. On Windows, holds the canonical directory path and
/// validates each opened handle via `FILE_FLAG_OPEN_REPARSE_POINT` + `FILE_SHARE_READ` +
/// `GetFinalPathNameByHandleW`.
pub struct ManagedRoot {
    #[cfg(unix)]
    dir_fd: std::os::fd::OwnedFd,
    #[cfg(not(unix))]
    directory: PathBuf,
}

impl ManagedRoot {
    fn open(directory: &Path) -> Option<Self> {
        let root = directory.canonicalize().ok()?;
        if !root.is_dir() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::fd::{FromRawFd, OwnedFd};
            use std::os::unix::ffi::OsStrExt;
            let c_path = CString::new(root.as_os_str().as_bytes()).ok()?;
            // SAFETY: `c_path` is a NUL-terminated path; `O_RDONLY | O_DIRECTORY | O_CLOEXEC`
            // opens a read-only directory fd owned by `OwnedFd` below.
            let fd = unsafe {
                libc::open(
                    c_path.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return None;
            }
            // SAFETY: `fd >= 0` is a freshly opened file descriptor owned exclusively here.
            let dir_fd = unsafe { OwnedFd::from_raw_fd(fd) };
            Some(Self { dir_fd })
        }
        #[cfg(not(unix))]
        {
            Some(Self { directory: root })
        }
    }

    #[cfg(unix)]
    fn read_segments(&self, segments: &[&str]) -> Option<Vec<u8>> {
        use std::ffi::CString;
        use std::io::Read as _;
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        if segments.is_empty() {
            return None;
        }
        let mut current: Option<OwnedFd> = None;
        for segment in &segments[..segments.len() - 1] {
            if segment.is_empty() || *segment == "." || *segment == ".." {
                return None;
            }
            let c_seg = CString::new(*segment).ok()?;
            let parent_fd = current
                .as_ref()
                .map_or_else(|| self.dir_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            // SAFETY: `parent_fd` is a live directory fd and `c_seg` is a NUL-terminated component;
            // `O_NOFOLLOW | O_DIRECTORY` refuses symlinks and non-directories without leaving the
            // open directory tree.
            let next_fd = unsafe {
                libc::openat(
                    parent_fd,
                    c_seg.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if next_fd < 0 {
                return None;
            }
            // SAFETY: `next_fd >= 0` is a freshly opened directory fd owned by `current`.
            current = Some(unsafe { OwnedFd::from_raw_fd(next_fd) });
        }
        let leaf = segments[segments.len() - 1];
        if leaf.is_empty() || leaf == "." || leaf == ".." {
            return None;
        }
        let c_leaf = CString::new(leaf).ok()?;
        let parent_fd = current
            .as_ref()
            .map_or_else(|| self.dir_fd.as_raw_fd(), AsRawFd::as_raw_fd);
        // SAFETY: `parent_fd` is a live directory fd and `c_leaf` is a NUL-terminated filename;
        // `O_NOFOLLOW` refuses symlinks and `O_NONBLOCK` avoids blocking on FIFOs before `fstat`.
        let file_fd = unsafe {
            libc::openat(
                parent_fd,
                c_leaf.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if file_fd < 0 {
            return None;
        }
        // SAFETY: `file_fd >= 0` is a freshly opened file descriptor now owned by `File`.
        let mut file = unsafe { std::fs::File::from_raw_fd(file_fd) };
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        Some(bytes)
    }

    #[cfg(windows)]
    fn read_segments(&self, segments: &[&str]) -> Option<Vec<u8>> {
        use std::io::Read as _;
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_NAME_NORMALIZED, FILE_SHARE_READ,
            GetFinalPathNameByHandleW, VOLUME_NAME_DOS,
        };
        if segments.is_empty() {
            return None;
        }
        let mut path = self.directory.clone();
        for segment in &segments[..segments.len() - 1] {
            if segment.is_empty() || *segment == "." || *segment == ".." {
                return None;
            }
            path.push(segment);
            if !std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
                return None;
            }
        }
        let leaf = segments[segments.len() - 1];
        if leaf.is_empty() || leaf == "." || leaf == ".." {
            return None;
        }
        path.push(leaf);
        // Open without following reparse points and refuse write/delete sharing while validated & read.
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)
            .ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        // Verify the open handle's final canonical path is strictly inside the expected boundary.
        let handle = file.as_raw_handle() as HANDLE;
        let flags = VOLUME_NAME_DOS | FILE_NAME_NORMALIZED;
        // SAFETY: passing a null buffer of length 0 queries the required UTF-16 length.
        let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, flags) };
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u16; needed as usize];
        // SAFETY: `buf` has capacity for `needed` UTF-16 code units.
        let len = unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), needed, flags) };
        if len == 0 || len >= needed {
            return None;
        }
        let final_path = PathBuf::from(std::ffi::OsString::from_wide(&buf[..len as usize]));
        let expected = if segments == ["deployment.json"] {
            final_path == self.directory.join("deployment.json")
        } else {
            let apps = self.directory.join("apps");
            final_path.starts_with(&apps) && final_path != apps
        };
        if !expected {
            return None;
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        Some(bytes)
    }

    #[cfg(not(any(unix, windows)))]
    fn read_segments(&self, segments: &[&str]) -> Option<Vec<u8>> {
        let mut path = self.directory.clone();
        for segment in segments {
            path.push(segment);
        }
        let found = path.canonicalize().ok()?;
        if !found.starts_with(&self.directory) || !found.is_file() {
            return None;
        }
        std::fs::read(&found).ok()
    }
}

/// Where the site's files come from.
pub enum Site {
    /// The deployer's `<app data>/site`, canonical (`cli` mode).
    Directory(PathBuf),
    /// The empty shell compiled into the binary, read through this lookup by relative path
    /// (fresh `managed` install before its first commit, or fail-closed fallback).
    Bundled(Lookup),
    /// `managed` mode with committed `desktop-state.json` (D168 amended):
    /// - Signed shell files (`index.html`, `404.html`, `assets/*`, `sandbox/*`) are served strictly
    ///   from `bundled` (`EmbeddedAssets`), ignoring any planted files in `directory`.
    /// - Only `deployment.json` and plugin `apps/*` are read from `directory` (`<app data>/site/`),
    ///   opened handle-relative without following symlinks or reparse points.
    /// - `frame_src` (`'none'` or `sandbox_origin()`) rewrites embedded shell HTML `<meta>` `frame-src`
    ///   in memory and drives the canonical desktop CSP HTTP header.
    Managed {
        root: ManagedRoot,
        bundled: Lookup,
        frame_src: String,
    },
}

impl Site {
    /// The deployer's site when it has an `index.html`, else `bundled` (`cli` mode / default helper).
    pub fn choose(directory: &Path, bundled: Lookup) -> Self {
        match directory.canonicalize() {
            Ok(root) if root.join("index.html").is_file() => Site::Directory(root),
            _ => Site::Bundled(bundled),
        }
    }

    /// Constructs a `managed` site serving signed shell assets from `bundled` with in-memory
    /// `frame-src` rewriting, and `deployment.json` + `apps/*` from canonical `directory`.
    /// Returns `None` if `frame_src` violates the desktop CSP ceiling or `directory` cannot be
    /// canonicalized as a directory.
    pub fn managed(
        directory: &Path,
        bundled: Lookup,
        frame_src: impl Into<String>,
    ) -> Option<Self> {
        Self::try_managed(directory, bundled, frame_src).ok()
    }

    /// Like [`Self::managed`], returning `bundled` back on failure so callers can fall back to
    /// [`Site::Bundled`] without losing access to embedded assets.
    pub(crate) fn try_managed(
        directory: &Path,
        bundled: Lookup,
        frame_src: impl Into<String>,
    ) -> Result<Self, Lookup> {
        let frame_src = frame_src.into();
        if !frame_src_allowed(&frame_src) {
            return Err(bundled);
        }
        let Some(root) = ManagedRoot::open(directory) else {
            return Err(bundled);
        };
        Ok(Site::Managed {
            root,
            bundled,
            frame_src,
        })
    }

    fn managed_frame_src(&self) -> Option<&str> {
        match self {
            Site::Managed { frame_src, .. } => Some(frame_src.as_str()),
            Site::Directory(_) | Site::Bundled(_) => None,
        }
    }

    fn read(&self, relative: &str, sandbox: bool) -> Option<(String, Vec<u8>)> {
        match self {
            Site::Directory(root) => {
                let file = resolve(root, relative, sandbox)?;
                let bytes = std::fs::read(&file).ok()?;
                let name = file
                    .strip_prefix(root)
                    .ok()?
                    .to_string_lossy()
                    .replace('\\', "/");
                // A link must not move a file into or out of a frame whose policy its path names, as the host refuses.
                if sandbox && frame_of(relative) != frame_of(&name) {
                    return None;
                }
                Some((name, bytes))
            }
            Site::Bundled(lookup) => {
                if sandbox && !relative.starts_with("sandbox/") {
                    return None;
                }
                lookup(relative).map(|bytes| (relative.to_owned(), bytes))
            }
            Site::Managed { root, bundled, .. } => {
                if sandbox {
                    if !relative.starts_with("sandbox/") {
                        return None;
                    }
                    return bundled(relative).map(|bytes| (relative.to_owned(), bytes));
                }
                if relative == "deployment.json" {
                    let bytes = root.read_segments(&["deployment.json"])?;
                    return Some(("deployment.json".to_owned(), bytes));
                }
                if relative.starts_with("apps/") {
                    let segments: Vec<&str> = relative.split('/').collect();
                    let bytes = root.read_segments(&segments)?;
                    return Some((relative.to_owned(), bytes));
                }
                if is_signed_shell_path(relative) {
                    return bundled(relative).map(|bytes| (relative.to_owned(), bytes));
                }
                None
            }
        }
    }
}

/// The request's path, decoded once, as a relative path of normal components only: `None` for anything
/// else (`..`, `.`, a backslash, a NUL, a drive or a root inside it).
fn relative_path(path: &str) -> Option<String> {
    let decoded = percent_decode_str(path).decode_utf8().ok()?;
    if decoded.contains(['\\', '\0', ':']) {
        return None;
    }
    let trimmed = decoded.trim_start_matches('/');
    let relative = Path::new(trimmed);
    if trimmed.is_empty() {
        return Some(String::new());
    }
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// The path-scoped frame a sandbox path belongs to, if any: its policy is chosen by the resolved name.
fn frame_of(path: &str) -> Option<&'static str> {
    [COPILOT_PATH, RENDERER_PATH]
        .into_iter()
        .find(|frame| path.starts_with(frame))
}

/// `relative` under `root`, both canonical: lexical containment alone does not catch a symbolic link.
fn resolve(root: &Path, relative: &str, sandbox: bool) -> Option<PathBuf> {
    let boundary = if sandbox {
        root.join("sandbox").canonicalize().ok()?
    } else {
        root.to_path_buf()
    };
    let found = root.join(relative).canonicalize().ok()?;
    (found.starts_with(root) && found.starts_with(&boundary) && found.is_file()).then_some(found)
}

/// Reads one HTML start-tag attribute starting at `pos` inside `tag`, advancing `pos`.
/// Returns `Ok(None)` at the end of attributes, `Ok(Some((name_lower, value)))` for a parsed attribute,
/// or `Err(())` for malformed syntax (such as an unclosed quoted value).
fn next_attr<'a>(tag: &'a str, pos: &mut usize) -> Result<Option<(String, Option<&'a str>)>, ()> {
    let bytes = tag.as_bytes();
    while *pos < bytes.len() && (bytes[*pos].is_ascii_whitespace() || bytes[*pos] == b'/') {
        *pos += 1;
    }
    if *pos >= bytes.len() {
        return Ok(None);
    }
    let name_start = *pos;
    while *pos < bytes.len()
        && !bytes[*pos].is_ascii_whitespace()
        && !matches!(bytes[*pos], b'=' | b'/' | b'>')
    {
        *pos += 1;
    }
    if *pos == name_start {
        return Err(());
    }
    let name = tag[name_start..*pos].to_ascii_lowercase();
    while *pos < bytes.len() && bytes[*pos].is_ascii_whitespace() {
        *pos += 1;
    }
    if *pos >= bytes.len() || bytes[*pos] != b'=' {
        return Ok(Some((name, None)));
    }
    *pos += 1; // '='
    while *pos < bytes.len() && bytes[*pos].is_ascii_whitespace() {
        *pos += 1;
    }
    if *pos >= bytes.len() {
        return Err(());
    }
    let value = match bytes[*pos] {
        q @ (b'"' | b'\'') => {
            *pos += 1;
            let val_start = *pos;
            while *pos < bytes.len() && bytes[*pos] != q {
                *pos += 1;
            }
            if *pos >= bytes.len() {
                return Err(());
            }
            let val = &tag[val_start..*pos];
            *pos += 1; // closing quote
            val
        }
        _ => {
            let val_start = *pos;
            while *pos < bytes.len()
                && !bytes[*pos].is_ascii_whitespace()
                && !matches!(bytes[*pos], b'>' | b'"' | b'\'')
            {
                *pos += 1;
            }
            &tag[val_start..*pos]
        }
    };
    Ok(Some((name, Some(value))))
}

/// Finds the closing `>` of an HTML start tag starting at `open_end` (right after the tag name),
/// respecting quoted attribute values so a `>` inside quotes does not end the tag early.
fn find_tag_end(html: &str, open_end: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = open_end;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(i),
            None => {}
        }
        i += 1;
    }
    None
}

/// Returns `Some(name_lower)` and the byte index immediately after an HTML tag name starting at `start`
/// (ASCII letter followed by any non-whitespace, non-`/`, non-`>` bytes, covering hyphenated custom elements).
fn read_tag_name(html: &str, start: usize) -> Option<(String, usize)> {
    let bytes = html.as_bytes();
    if !bytes.get(start).is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }
    let mut end = start + 1;
    while end < bytes.len()
        && !bytes[end].is_ascii_whitespace()
        && !matches!(bytes[end], b'/' | b'>')
    {
        end += 1;
    }
    Some((html[start..end].to_ascii_lowercase(), end))
}

/// The `<meta>` policy of a shell page, refused as the hosted server refuses it (`metaPolicy`): not exactly
/// one active `<meta http-equiv="Content-Security-Policy">` element in `<head>` (following HTML's "in head"
/// insertion mode: only whitespace, comments, doctype, and head-valid elements keep `<head>` open; any other
/// start tag — including hyphenated custom elements or body elements without `<body>` — or non-whitespace text
/// closes `<head>`, raw/RCDATA elements (`<title>`, `<style>`, `<script>`) are skipped whole, and
/// `<template>`, `<noscript>`, and `<noframes>` fail closed), no `content` attribute, duplicate
/// `http-equiv`/`content` attributes, an entity or a line break, or a directive only a header may carry.
pub fn meta_policy(html: &str) -> Option<&str> {
    meta_policy_span(html).map(|span| &html[span])
}

/// Byte range of the single active `<meta http-equiv="Content-Security-Policy">` `content` attribute
/// value inside `html`'s `<head>`, validated identically to [`meta_policy`].
fn meta_policy_span(html: &str) -> Option<std::ops::Range<usize>> {
    let bytes = html.as_bytes();
    let lower = html.to_ascii_lowercase();
    let mut policies: Vec<Option<std::ops::Range<usize>>> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if bytes[i] != b'<' {
            // Non-whitespace character data implicitly closes `<head>` in HTML5.
            break;
        }
        if lower[i..].starts_with("<!--") {
            let Some(end) = lower[i + 4..].find("-->") else {
                // Unclosed comment consumes the rest of the document.
                break;
            };
            i = i + 4 + end + 3;
            continue;
        }
        // Only `<!doctype ...>` declarations are valid before/in `<head>`; reject/stop on anything else.
        if lower[i..].starts_with("<!doctype")
            && bytes
                .get(i + 9)
                .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>')
        {
            let Some(rel) = html[i + 9..].find('>') else {
                break;
            };
            i = i + 9 + rel + 1;
            continue;
        }
        // Closing tags: `</head>` ends `<head>`; any other closing tag before `</head>` stops head scanning.
        if bytes.get(i + 1) == Some(&b'/') {
            break;
        }
        // Start tag: allow strictly the elements valid in HTML's "in head" insertion mode; any other element
        // (such as `<body>`, `<div>`, `<p>`, or a hyphenated custom element) implicitly closes `<head>`.
        let Some((name, after_name)) = read_tag_name(html, i + 1) else {
            break;
        };
        let tag_end = find_tag_end(html, after_name)?;
        match name.as_str() {
            "html" | "head" | "base" | "basefont" | "bgsound" | "link" => {
                i = tag_end + 1;
            }
            "title" | "style" | "script" => {
                // Non-nestable RCDATA / raw-text head elements: skip to their matching closing tag.
                let close = format!("</{name}");
                let mut search = tag_end + 1;
                let mut closed = false;
                while let Some(rel) = lower[search..].find(&close) {
                    let after_close = search + rel + close.len();
                    if bytes
                        .get(after_close)
                        .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
                    {
                        let close_end = find_tag_end(html, after_close)?;
                        i = close_end + 1;
                        closed = true;
                        break;
                    }
                    search = after_close;
                }
                if !closed {
                    break;
                }
            }
            "template" | "noscript" | "noframes" => {
                // Nestable or scripting-dependent head elements are ambiguous for static CSP inspection:
                // fail closed instead of guessing template/noscript depth.
                return None;
            }
            "meta" => {
                let attrs_slice = &html[after_name..tag_end];
                let mut pos = 0;
                let mut http_equiv: Option<Option<&str>> = None;
                let mut content: Option<Option<std::ops::Range<usize>>> = None;
                while let Some((attr_name, value)) = next_attr(attrs_slice, &mut pos).ok()? {
                    if attr_name == "http-equiv" && http_equiv.replace(value).is_some() {
                        return None;
                    }
                    if attr_name == "content" {
                        let span = value.map(|val| {
                            let start = val.as_ptr() as usize - html.as_ptr() as usize;
                            start..start + val.len()
                        });
                        if content.replace(span).is_some() {
                            return None;
                        }
                    }
                }
                if http_equiv
                    .flatten()
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("content-security-policy"))
                {
                    policies.push(content.flatten());
                }
                i = tag_end + 1;
            }
            _ => {
                // Any non-head start tag implicitly closes `<head>`, so later `<meta>` tags are inactive.
                break;
            }
        }
    }
    let [Some(span)] = policies.as_slice() else {
        return None;
    };
    let content = &html[span.clone()];
    if content.contains(['&', '\r', '\n']) {
        return None;
    }
    let header_only = content.split(';').any(|directive| {
        let name = directive
            .trim()
            .split_ascii_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        matches!(
            name.as_str(),
            "frame-ancestors" | "form-action" | "sandbox" | "report-uri"
        )
    });
    (!header_only).then(|| span.clone())
}

/// Rewrites the `<meta http-equiv="Content-Security-Policy">` `frame-src` directive of a signed
/// desktop shell HTML page in memory (amendment 9.2; D168 amended), enforcing Loam's fixed desktop
/// CSP ceiling (`frame_src` must be `'none'` or [`sandbox_origin`], and the source `<meta>` must
/// already pass [`desktop_shell_policy`]). The `build.rs` no-shell placeholder (`default-src 'none'`)
/// is preserved untouched rather than widened.
pub fn rewrite_frame_src(html: &str, frame_src: &str) -> Option<String> {
    if !frame_src_allowed(frame_src) {
        return None;
    }
    let span = meta_policy_span(html)?;
    let bytes = html.as_bytes();
    // Require a double-quoted `content="..."` attribute so inserting `'none'` can never break quotes.
    if span.start == 0
        || bytes.get(span.start - 1) != Some(&b'"')
        || bytes.get(span.end) != Some(&b'"')
    {
        return None;
    }
    let meta = &html[span.clone()];
    let checked = desktop_shell_policy(meta)?;
    if checked == format!("default-src 'none'; {FRAME_ANCESTORS_NONE}") {
        return Some(html.to_owned());
    }
    let rewritten_meta = format!(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src {frame_src}; object-src 'none'; base-uri 'none'"
    );
    let mut out =
        String::with_capacity(html.len() - (span.end - span.start) + rewritten_meta.len());
    out.push_str(&html[..span.start]);
    out.push_str(&rewritten_meta);
    out.push_str(&html[span.end..]);
    Some(out)
}

/// Validates a shell page's `<meta>` policy against Loam's fixed desktop CSP ceiling and returns the
/// Rust-constructed canonical HTTP `Content-Security-Policy` header (including `frame-ancestors 'none'`).
///
/// Only two shapes are accepted:
/// 1. The `build.rs` no-shell placeholder (`default-src 'none'`).
/// 2. The exact desktop shell policy (`default-src 'self'`, `script-src 'self'`, `style-src 'self'`,
///    `img-src 'self' data:`, `connect-src 'self' ipc: http://ipc.localhost`, `frame-src 'none'` or
///    `sandbox_origin()`, `object-src 'none'`, `base-uri 'none'`).
///
/// Any widened, missing, duplicate, or unknown directive is refused (`None`), so tampering with an
/// `index.html` on disk can never widen the HTTP CSP header emitted by `loam://localhost`.
pub fn desktop_shell_policy(meta: &str) -> Option<String> {
    let mut directives: HashMap<String, Vec<&str>> = HashMap::new();
    for raw in meta.split(';') {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_ascii_whitespace();
        let name = parts.next()?.to_ascii_lowercase();
        let values: Vec<&str> = parts.collect();
        if values.is_empty() || directives.insert(name, values).is_some() {
            return None;
        }
    }
    if directives.len() == 1
        && directives.get("default-src").map(Vec::as_slice) == Some(&["'none'"][..])
    {
        return Some(format!("default-src 'none'; {FRAME_ANCESTORS_NONE}"));
    }
    if directives.len() != 8 {
        return None;
    }
    let exact =
        |name: &str, expected: &[&str]| directives.get(name).map(Vec::as_slice) == Some(expected);
    if !exact("default-src", &["'self'"])
        || !exact("script-src", &["'self'"])
        || !exact("style-src", &["'self'"])
        || !exact("img-src", &["'self'", "data:"])
        || !exact("connect-src", &["'self'", "ipc:", "http://ipc.localhost"])
        || !exact("object-src", &["'none'"])
        || !exact("base-uri", &["'none'"])
    {
        return None;
    }
    let sandbox = sandbox_origin();
    let frame_src = match directives.get("frame-src").map(Vec::as_slice) {
        Some(["'none'"]) => "'none'",
        Some([origin]) if *origin == sandbox => sandbox,
        _ => return None,
    };
    Some(format!(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src {frame_src}; object-src 'none'; base-uri 'none'; {FRAME_ANCESTORS_NONE}"
    ))
}

fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn not_found() -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(404)
        .header("Content-Security-Policy", INERT_POLICY)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(Cow::Borrowed(&[][..]))
        .expect("a 404")
}

/// One request of either protocol. `sandbox` serves the site's `sandbox/` and nothing else.
pub fn serve(
    site: &Site,
    sandbox: bool,
    request: &Request<Vec<u8>>,
) -> Response<Cow<'static, [u8]>> {
    let method = request.method().as_str();
    if method != "GET" && method != "HEAD" {
        return not_found();
    }
    let Some(relative) = relative_path(request.uri().path()) else {
        return not_found();
    };
    let wants_html = request
        .headers()
        .get("accept")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/html"));
    let index = || site.read("index.html", false);
    let found = if relative.is_empty() {
        if sandbox { None } else { index() }
    } else {
        site.read(&relative, sandbox).or_else(|| {
            // D74's fallback: `index.html` for a path with no file, asked for as a page.
            let extensionless = Path::new(&relative).extension().is_none();
            (!sandbox && wants_html && extensionless)
                .then(index)
                .flatten()
        })
    };
    let Some((name, mut bytes)) = found else {
        return not_found();
    };
    let shell_page = !sandbox && (name == "index.html" || name == "404.html");
    let policy = if sandbox && name.starts_with(COPILOT_PATH) {
        copilot_policy()
    } else if sandbox && name.starts_with(RENDERER_PATH) {
        renderer_policy()
    } else if sandbox {
        // No request of the proxy's own, and so no IPC, whatever its page's <meta> says: a header and a <meta>
        // policy both apply, and a view's srcdoc document inherits it (10.2).
        format!("connect-src 'none'; frame-ancestors {}", shell_origin())
    } else if shell_page {
        if let Some(frame_src) = site.managed_frame_src() {
            let Ok(html) = std::str::from_utf8(&bytes) else {
                return not_found();
            };
            let Some(rewritten) = rewrite_frame_src(html, frame_src) else {
                return not_found();
            };
            let Some(meta) = meta_policy(&rewritten) else {
                return not_found();
            };
            let Some(checked) = desktop_shell_policy(meta) else {
                return not_found();
            };
            bytes = rewritten.into_bytes();
            checked
        } else {
            let Ok(html) = std::str::from_utf8(&bytes) else {
                return not_found();
            };
            let Some(meta) = meta_policy(html) else {
                return not_found();
            };
            let Some(checked) = desktop_shell_policy(meta) else {
                return not_found();
            };
            checked
        }
    } else {
        INERT_POLICY.to_owned()
    };
    Response::builder()
        .header("Content-Type", mime(&name))
        .header("Content-Security-Policy", policy)
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header(
            "Cache-Control",
            if name.starts_with("assets/") {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            },
        )
        .body(Cow::Owned(if method == "HEAD" {
            Vec::new()
        } else {
            bytes
        }))
        .expect("a response")
}

#[cfg(test)]
#[path = "site_tests.rs"]
mod tests;
