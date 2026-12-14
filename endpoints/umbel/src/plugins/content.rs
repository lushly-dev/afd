//! The `content` and `content_write` grants (phase 2 specification, section 3.3): the files of a
//! space's collection roots, confined to each root.
//!
//! Reads list and open files under a root, never following a symbolic link inside it, at most
//! `max_file_bytes` per file and 64 MiB per call. A write replaces or creates one file by writing
//! a temporary file in the same directory, syncing it and renaming it over the target, after
//! checking an expected content hash. The check and the rename are not atomic against a writer
//! outside Umbel; Umbel's own writers are serialised by the document store's compare-and-set.
//! A hard link in the root is replaced by the rename, not written through.

use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;

use umbel_sdk::{
    CollectionInfo, ContentEntry, ContentServices, ContentWriteServices, HostError as ServiceError,
};
use umbel_store::{ContentHash, Expect, Page, RelativePathProblem, check_relative_path};

use super::grants::CallServices;
use crate::workspace::{CollectionConfig, CollectionKind, CollectionSource, SpaceId, resolve_root};

type Result<T> = std::result::Result<T, ServiceError>;

/// A store-held collection's export sidecar, at its root (phase 6 section 5.8).
const EXPORT_SIDECAR: &str = ".umbel-export.json";
/// The export sidecar's own bound, apart from the collection's `max_file_bytes`: it holds an
/// entry for every file, its path and id and about 90 bytes more (phase 6, the amendments from
/// step 10, say how many fit).
const EXPORT_SIDECAR_MAX_BYTES: u64 = 32 * 1024 * 1024;

/// The most file bytes one call reads.
const MAX_CONTENT_READ_BYTES: u64 = 64 * 1024 * 1024;
/// The most entries one `content_list` page holds.
const MAX_LIST: u32 = 1000;

fn io(error: &std::io::Error, what: &Path) -> ServiceError {
    ServiceError::Io(format!("{}: {error}", what.display()))
}

/// Why `path` cannot name a file inside a root, if it cannot.
fn path_problem(path: &str) -> Option<&'static str> {
    match check_relative_path(path) {
        Ok(()) => None,
        Err(RelativePathProblem::Empty) => Some("is empty"),
        Err(RelativePathProblem::LeadingSlash | RelativePathProblem::Backslash) => {
            Some("must be relative with `/` separators")
        }
        Err(RelativePathProblem::Control) => Some("holds a control character"),
        Err(RelativePathProblem::EmptySegment | RelativePathProblem::DotSegment) => {
            Some("must not hold an empty, `.` or `..` segment")
        }
        Err(RelativePathProblem::Colon | RelativePathProblem::NonNormal) => {
            Some("must not hold a `:` (drive prefix or stream) or non-normal path component")
        }
        Err(_) => Some("is not a valid relative path"),
    }
}

/// The SHA-256 of the file `<root>/<path>` of `collection` in `space`, read through the confined
/// reader `content_read` uses: `None` when the collection or its root is missing, the path
/// cannot name a file inside the root or passes through a symbolic link, or the file is absent,
/// not a regular file or not `size` bytes long.
///
/// This is the host's own check that a stored document is its file on disk (the records host
/// specification, section 3's rule 2 and section 6.2's check 4), so it asks no grant of a
/// plugin and counts toward no budget of a call. A file is read only when its length is `size`,
/// which the caller has held to a document's size: at most `MAX_DOCUMENT_BYTES`.
pub(crate) fn file_hash(
    workspace: &crate::workspace::Workspace,
    space: &str,
    collection: &str,
    path: &str,
    size: u64,
) -> Option<ContentHash> {
    let declared = workspace
        .config()
        .spaces
        .iter()
        .find(|declared| declared.id.as_str() == space)
        .and_then(|declared| declared.collections.iter().find(|c| c.id == collection))?;
    let root = resolve_root(workspace.root(), &declared.root).ok()?;
    if path_problem(path).is_some() || size > umbel_store::MAX_DOCUMENT_BYTES as u64 {
        return None;
    }
    let file = confined(&root, path, true).ok()?;
    let meta = fs::symlink_metadata(&file).ok()?;
    if !meta.is_file() || meta.len() != size {
        return None;
    }
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    File::open(&file)
        .and_then(|file| file.take(size.saturating_add(1)).read_to_end(&mut bytes))
        .ok()?;
    Some(ContentHash::of(&bytes))
}

impl CallServices {
    /// Whether the files of `collection` in `space` may be read or written in this call (phase 6
    /// section 5.8, D146, and the amendments from step 10): always for a collection read from its
    /// files; for a store-held one, whose document store is the source, only by the operator at
    /// the command line, where `sources-import` and `sources-export` reach its folder. Anyone else
    /// is answered `PLUGIN_GRANT_UNAVAILABLE`, and a missing space or collection is left to the
    /// call's own checks.
    fn files_of(&self, space: &str, collection: &str) -> Result<()> {
        if self.store_held(space, collection) && !crate::access::is_operator(&self.context) {
            return Err(ServiceError::NotGranted(format!(
                "{}: the collection `{collection}` of `{space}` is store-held (D146): its documents are the source, and its folder is read and written only by sources-import and sources-export at the operator's command line",
                crate::plugins::error::codes::PLUGIN_GRANT_UNAVAILABLE
            )));
        }
        Ok(())
    }

    /// The most bytes one file of `collection` may hold: its `max_file_bytes`, or the export
    /// sidecar's own bound for the sidecar at a store-held collection's root.
    fn file_cap(&self, space: &str, collection: &str, path: &str, max_file_bytes: u64) -> u64 {
        if path == EXPORT_SIDECAR && self.store_held(space, collection) {
            EXPORT_SIDECAR_MAX_BYTES
        } else {
            max_file_bytes
        }
    }

    /// Whether `collection` of `space` is held in the store (phase 6 section 5.8).
    fn store_held(&self, space: &str, collection: &str) -> bool {
        SpaceId::parse(space).is_ok_and(|id| {
            self.shared
                .workspace
                .config()
                .backends
                .source_of(&id, collection)
                == CollectionSource::Store
        })
    }

    /// The collection `collection` of `space`, and its canonical root.
    fn collection(&self, space: &str, collection: &str) -> Result<(&CollectionConfig, PathBuf)> {
        let config = self.shared.workspace.config();
        let declared = config
            .spaces
            .iter()
            .find(|declared| declared.id.as_str() == space)
            .and_then(|declared| declared.collections.iter().find(|c| c.id == collection))
            .ok_or_else(|| {
                ServiceError::NotFound(format!(
                    "the space `{space}` declares no collection `{collection}`"
                ))
            })?;
        let root = resolve_root(self.shared.workspace.root(), &declared.root).map_err(|_| {
            ServiceError::NotFound(format!(
                "the root `{}` of collection `{collection}` is missing, not a directory or outside the workspace",
                declared.root
            ))
        })?;
        Ok((declared, root))
    }

    /// [`file_hash`] for this call's workspace.
    pub(super) fn own_file_hash(
        &self,
        space: &str,
        collection: &str,
        path: &str,
        size: u64,
    ) -> Option<ContentHash> {
        // A store-held collection's folder is not the document's source, and no caller but the
        // operator reads it (phase 6, the amendments from step 10): never equal.
        if self.store_held(space, collection) {
            return None;
        }
        file_hash(&self.shared.workspace, space, collection, path, size)
    }

    pub(super) fn svc_content_list(
        &self,
        space: &str,
        collection: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<ContentEntry>> {
        self.content_scope("content", space)?;
        self.files_of(space, collection)?;
        if !(1..=MAX_LIST).contains(&limit) {
            return Err(ServiceError::Invalid(format!(
                "limit must be from 1 to {MAX_LIST}"
            )));
        }
        let (_config, root) = self.collection(space, collection)?;
        let mut found = Vec::new();
        walk(
            &root,
            "",
            after,
            usize::try_from(limit).unwrap_or(1000) + 1,
            &mut found,
        )?;
        let next = (found.len() > usize::try_from(limit).unwrap_or(1000))
            .then(|| {
                found
                    .get(found.len() - 2)
                    .map(|e: &ContentEntry| e.path.clone())
            })
            .flatten();
        found.truncate(usize::try_from(limit).unwrap_or(1000));
        Ok(Page { items: found, next })
    }

    pub(super) fn svc_content_collections(&self, space: &str) -> Result<Vec<CollectionInfo>> {
        self.content_scope("content", space)?;
        let config = self.shared.workspace.config();
        let declared = config
            .spaces
            .iter()
            .find(|declared| declared.id.as_str() == space)
            .ok_or_else(|| {
                ServiceError::NotFound(format!("the space `{space}` is not declared"))
            })?;
        Ok(declared
            .collections
            .iter()
            .map(|collection| CollectionInfo {
                id: collection.id.clone(),
                kind: collection.kind.as_str().to_owned(),
                include: collection.include.clone(),
                exclude: collection.exclude.clone(),
                access: collection.access.clone(),
                sensitivity: collection.sensitivity.clone(),
                default_type: collection.default_type.clone(),
                strict: collection.strict,
                max_file_bytes: collection.max_file_bytes,
                source: match config.backends.source_of(&declared.id, &collection.id) {
                    CollectionSource::Store => "store",
                    CollectionSource::Files => "files",
                }
                .to_owned(),
            })
            .collect())
    }

    pub(super) fn svc_content_read(
        &self,
        space: &str,
        collection: &str,
        path: &str,
    ) -> Result<Vec<u8>> {
        self.content_scope("content", space)?;
        self.files_of(space, collection)?;
        let (config, root) = self.collection(space, collection)?;
        if let Some(problem) = path_problem(path) {
            return Err(ServiceError::Invalid(format!(
                "the path `{path}` {problem}"
            )));
        }
        let file = confined(&root, path, true)?;
        let meta = fs::symlink_metadata(&file).map_err(|error| match error.kind() {
            ErrorKind::NotFound => {
                ServiceError::NotFound(format!("`{collection}` holds no file `{path}`"))
            }
            _ => io(&error, &file),
        })?;
        if !meta.is_file() {
            return Err(ServiceError::NotFound(format!(
                "`{path}` is not a regular file of `{collection}`"
            )));
        }
        let cap = self.file_cap(space, collection, path, config.max_file_bytes);
        if meta.len() > cap {
            return Err(ServiceError::TooLarge(format!(
                "`{path}` is {} bytes; the collection's max_file_bytes is {cap}",
                meta.len(),
            )));
        }
        let total = self.content_bytes.fetch_add(meta.len(), Ordering::Relaxed) + meta.len();
        if total > MAX_CONTENT_READ_BYTES {
            return Err(ServiceError::TooLarge(format!(
                "a call may read at most {MAX_CONTENT_READ_BYTES} bytes of files"
            )));
        }
        let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
        File::open(&file)
            .and_then(|mut f| f.read_to_end(&mut bytes))
            .map_err(|error| io(&error, &file))?;
        Ok(bytes)
    }

    pub(super) fn svc_content_replace(
        &self,
        space: &str,
        collection: &str,
        path: &str,
        bytes: &[u8],
        expect: Expect,
    ) -> Result<ContentHash> {
        self.content_write_scope(space, collection)?;
        self.files_of(space, collection)?;
        let (config, root) = self.collection(space, collection)?;
        if let Some(problem) = path_problem(path) {
            return Err(ServiceError::Invalid(format!(
                "the path `{path}` {problem}"
            )));
        }
        let name = path.rsplit('/').next().unwrap_or(path);
        if matches!(name, "index.md" | "log.md") {
            return Err(ServiceError::Invalid(format!(
                "`{name}` is reserved by the container format and is never written"
            )));
        }
        // The one file a markdown collection holds that is not markdown: a store-held collection's
        // export sidecar at its root (phase 6 section 5.8), which no import reads as a document.
        let sidecar = path == EXPORT_SIDECAR && self.store_held(space, collection);
        if config.kind == CollectionKind::Markdown && !name.ends_with(".md") && !sidecar {
            return Err(ServiceError::Invalid(
                "a markdown collection holds only .md files".to_owned(),
            ));
        }
        let cap = self.file_cap(space, collection, path, config.max_file_bytes);
        if bytes.len() as u64 > cap {
            return Err(ServiceError::TooLarge(format!(
                "{} bytes exceed the collection's max_file_bytes of {cap}",
                bytes.len(),
            )));
        }
        let target = confined(&root, path, false)?;
        let current = match fs::symlink_metadata(&target) {
            Ok(meta) if meta.is_file() => Some(
                fs::read(&target)
                    .map(|existing| ContentHash::of(&existing))
                    .map_err(|error| io(&error, &target))?,
            ),
            Ok(_) => {
                return Err(ServiceError::Invalid(format!(
                    "`{path}` exists and is not a regular file; it is never replaced"
                )));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => return Err(io(&error, &target)),
        };
        let conflict = |current: &Option<ContentHash>| ServiceError::Conflict {
            current: current.as_ref().map(ToString::to_string),
        };
        match &expect {
            Expect::Any => {}
            Expect::Absent if current.is_some() => return Err(conflict(&current)),
            Expect::Absent => {}
            Expect::Hash(hash) if current.as_ref() != Some(hash) => return Err(conflict(&current)),
            Expect::Hash(_) => {}
            Expect::Rev(_) => {
                return Err(ServiceError::Invalid(
                    "content_replace does not support Expect::Rev; use Expect::Hash or Expect::Absent"
                        .to_owned(),
                ));
            }
        }
        let parent = target.parent().unwrap_or(&root);
        fs::create_dir_all(parent).map_err(|error| io(&error, parent))?;
        // A directory just created must still be inside the root (no symlink raced in).
        confined(&root, path, false)?;
        let temporary = parent.join(format!(".umbel-write-{}", crate::host::new_trace_id()));
        let written = (|| {
            let mut file = File::create(&temporary)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            fs::rename(&temporary, &target)
        })();
        if let Err(error) = written {
            let _ = fs::remove_file(&temporary);
            return Err(io(&error, &target));
        }
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(ContentHash::of(bytes))
    }
}

/// The file `path` under `root`, with every existing component checked not to be a symbolic
/// link (`must_exist` says whether a missing one is an error here; the caller decides).
fn confined(root: &Path, path: &str, _must_exist: bool) -> Result<PathBuf> {
    if let Some(problem) = path_problem(path) {
        return Err(ServiceError::Invalid(format!("`{path}` {problem}")));
    }
    let mut at = root.to_path_buf();
    for part in path.split('/') {
        let mut components = Path::new(part).components();
        match (components.next(), components.next()) {
            (Some(Component::Normal(_)), None) => {}
            _ => {
                return Err(ServiceError::Invalid(format!(
                    "`{path}` holds an invalid path segment `{part}`"
                )));
            }
        }
        at.push(part);
        if !at.starts_with(root) {
            return Err(ServiceError::Invalid(format!(
                "`{path}` escapes the collection root"
            )));
        }
        match fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(ServiceError::Invalid(format!(
                    "`{path}` passes through a symbolic link; links inside a root are not followed"
                )));
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(io(&error, &at)),
        }
    }
    Ok(at)
}

/// Walk `dir` (relative path `prefix`) in global path order, collecting regular files after
/// `after`, at most `want`. Symbolic links are skipped; so are paths that are not valid UTF-8.
fn walk(
    dir: &Path,
    prefix: &str,
    after: Option<&str>,
    want: usize,
    found: &mut Vec<ContentEntry>,
) -> Result<()> {
    let mut entries: Vec<(String, bool, PathBuf, fs::Metadata)> = Vec::new();
    for entry in fs::read_dir(dir).map_err(|error| io(&error, dir))? {
        let entry = entry.map_err(|error| io(&error, dir))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() || meta.is_file() {
            entries.push((name, meta.is_dir(), entry.path(), meta));
        }
    }
    // A directory sorts as `name/`, so the walk visits paths in plain string order.
    entries.sort_by(|a, b| {
        let key = |(name, dir, ..): &(String, bool, PathBuf, fs::Metadata)| {
            if *dir {
                format!("{name}/")
            } else {
                name.clone()
            }
        };
        key(a).cmp(&key(b))
    });
    for (name, is_dir, path, meta) in entries {
        if found.len() >= want {
            return Ok(());
        }
        let relative = format!("{prefix}{name}");
        if is_dir {
            let inside = format!("{relative}/");
            if after.is_some_and(|a| a > inside.as_str() && !a.starts_with(&inside)) {
                continue;
            }
            walk(&path, &inside, after, want, found)?;
        } else {
            if after.is_some_and(|a| relative.as_str() <= a) {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0));
            found.push(ContentEntry {
                path: relative,
                size: meta.len(),
                mtime_ms,
            });
        }
    }
    Ok(())
}

impl ContentServices for CallServices {
    fn content_list(
        &self,
        space: &str,
        collection: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<ContentEntry>> {
        self.timed("content_list", || {
            self.svc_content_list(space, collection, after, limit)
        })
    }

    fn content_collections(&self, space: &str) -> Result<Vec<CollectionInfo>> {
        self.timed("content_collections", || {
            self.svc_content_collections(space)
        })
    }

    fn content_read(&self, space: &str, collection: &str, path: &str) -> Result<Vec<u8>> {
        self.timed("content_read", || {
            self.svc_content_read(space, collection, path)
        })
    }
}

impl ContentWriteServices for CallServices {
    fn content_replace(
        &self,
        space: &str,
        collection: &str,
        path: &str,
        bytes: &[u8],
        expect: Expect,
    ) -> Result<ContentHash> {
        self.timed("content_replace", || {
            self.svc_content_replace(space, collection, path, bytes, expect)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_must_stay_relative_and_clean() {
        for bad in [
            "",
            "/a",
            "a\\b",
            "a//b",
            "a/./b",
            "../a",
            "a/..",
            "a\nb",
            "C:state/keys/http.token",
            "c:secret.md",
            "sub/D:secret.md",
            "C:/Windows/win.ini",
            "doc.md:Zone.Identifier",
        ] {
            assert!(path_problem(bad).is_some(), "{bad:?}");
        }
        for good in ["a.md", "dir/a.md", ".hidden/x", ".umbel-access.toml"] {
            assert!(path_problem(good).is_none(), "{good}");
        }
        assert_eq!(
            path_problem("a//b:c"),
            Some("must not hold an empty, `.` or `..` segment")
        );
    }

    #[test]
    fn confined_rejects_windows_drive_relative_escape() {
        let dir = tempfile::tempdir().unwrap();
        let err = confined(dir.path(), "C:state/keys/http.token", false).unwrap_err();
        assert!(matches!(err, ServiceError::Invalid(_)), "{err:?}");
    }

    #[test]
    fn the_walk_is_in_string_order_and_pages() {
        let dir = tempfile::tempdir().unwrap();
        for file in ["a.md", "a/b.md", "a/c.md", "b.md", "z/y/x.md"] {
            let path = dir.path().join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"x").unwrap();
        }
        let list = |after: Option<&str>, want: usize| {
            let mut found = Vec::new();
            walk(dir.path(), "", after, want, &mut found).unwrap();
            found.into_iter().map(|e| e.path).collect::<Vec<_>>()
        };
        assert_eq!(
            list(None, 10),
            ["a.md", "a/b.md", "a/c.md", "b.md", "z/y/x.md"]
        );
        assert_eq!(list(Some("a/b.md"), 2), ["a/c.md", "b.md"]);
        assert_eq!(list(Some("b.md"), 10), ["z/y/x.md"]);
        assert_eq!(list(Some("z/y/x.md"), 10), Vec::<String>::new());
    }
}
