//! Local plaintext index cache (`state/cache/index/<backend>/<schema>/`, mode 0700; phase 6
//! specification, section 4.8; D139).
//!
//! Each immutable tantivy segment file is streamed from PostgreSQL in 1 MiB chunks, verified
//! against its AEAD seal, canonical row mirror, chunk count, chunk epochs and byte size, and
//! published once into the local cache as a mode `0600` regular file via an exclusive staging
//! descriptor + hard-link/unlink publish. Cached files are served through a file-backed
//! [`CachedFileHandle`] (`FileExt::read_exact_at` on Unix) so searches never copy whole segments
//! into heap memory.
//!
//! Retired or moved spaces have their cache directory deleted immediately under a shared
//! retirement gate that prevents in-flight cold reads from recreating plaintext. At startup,
//! [`cleanup_unregistered_index_caches`] / [`cleanup_unregistered_index_caches_from_db`] remove
//! any cached schema directories whose schema is no longer registered or has been retired.
//!
//! On Unix every directory traversal, file open, publication, pruning and recursive removal under
//! `<cache_root>/<backend>/<schema>/` is anchored to validated `rustix::fs` directory descriptors
//! (`openat`, `mkdirat`, `linkat`, `unlinkat`, `statat`, `fstat`, `fchmod` with
//! `OFlags::NOFOLLOW | OFlags::DIRECTORY`), eliminating path-resolution TOCTOU races without
//! `unsafe`, and every cached read verifies regular-file type and `0600` permissions on the
//! opened descriptor.

use std::collections::HashSet;
use std::fs::File;
use std::io;
use std::ops::Range;
use std::path::{Component, Path, PathBuf};

use super::sweep_lock::HeldSweepLock;
use std::sync::{Arc, PoisonError, RwLock};
use std::time::{Duration, SystemTime};

use tantivy::HasLen;
use tantivy::directory::{FileHandle, OwnedBytes};
use umbel_store::StoreError;

use crate::connect::PgPool;
use crate::error::{map_pg_error, map_pool_error};
use crate::schema::SchemaName;
use crate::seal::{encode_hex, fill_random};
use crate::tx::{TxAccess, begin_read_tx};

/// Staging file prefix reserved for in-flight local writes and cache downloads.
const STAGING_PREFIX: &str = ".tmp-";
/// Internal lockfile serializing staging file creation (`lock_shared`) against startup `.tmp-*`
/// sweeping (`try_lock` exclusive) so a concurrent opener can never unlink a staging file between
/// `openat(O_CREAT)` and `file.lock()`.
pub(super) const SWEEP_LOCK_FILE: &str = ".cache-sweep.lock";

/// Validate a backend identifier segment used under `state/cache/index/<backend>/`.
///
/// # Errors
/// [`StoreError::Invalid`] if `backend_id` is empty, over 64 bytes, or contains unsafe path
/// characters.
pub(crate) fn validate_backend_id(backend_id: &str) -> Result<(), StoreError> {
    if backend_id.is_empty()
        || backend_id.len() > 64
        || !backend_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(StoreError::invalid(format!(
            "invalid backend id `{backend_id}` for index cache directory"
        )));
    }
    Ok(())
}

/// Validate a flat tantivy filename (single normal component, no path separators, no traversal,
/// and not colliding with internal `.tmp-` staging files).
///
/// # Errors
/// [`StoreError::Invalid`] if `path` is not a single safe UTF-8 filename.
pub(crate) fn validate_index_file_name(path: &Path) -> Result<String, StoreError> {
    let mut comps = path.components();
    let Some(Component::Normal(os_name)) = comps.next() else {
        return Err(StoreError::invalid(format!(
            "invalid index filename `{}`",
            path.display()
        )));
    };
    if comps.next().is_some() {
        return Err(StoreError::invalid(format!(
            "index filename `{}` must not contain subdirectories",
            path.display()
        )));
    }
    let Some(name) = os_name.to_str() else {
        return Err(StoreError::invalid(
            "index filename must be valid UTF-8".to_owned(),
        ));
    };
    if name.is_empty()
        || name.len() > 255
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.starts_with(STAGING_PREFIX)
        || name == SWEEP_LOCK_FILE
    {
        return Err(StoreError::invalid(format!(
            "invalid index filename `{name}`"
        )));
    }
    Ok(name.to_owned())
}

/// File-backed tantivy [`FileHandle`] serving exact byte ranges directly from a validated cached
/// file descriptor without copying whole segments into heap memory.
#[derive(Debug)]
pub(crate) struct CachedFileHandle {
    #[cfg(unix)]
    file: File,
    #[cfg(not(unix))]
    file: std::sync::Mutex<File>,
    len: usize,
}

impl CachedFileHandle {
    pub(crate) fn new(file: File, label: &str) -> Result<Self, StoreError> {
        let meta = file
            .metadata()
            .map_err(|e| StoreError::Io(format!("stat cached `{label}`: {e}")))?;
        let len = usize::try_from(meta.len()).map_err(|_| {
            StoreError::TooLarge(format!("cached `{label}` exceeds platform address space"))
        })?;
        Ok(Self {
            #[cfg(unix)]
            file,
            #[cfg(not(unix))]
            file: std::sync::Mutex::new(file),
            len,
        })
    }
}

impl HasLen for CachedFileHandle {
    fn len(&self) -> usize {
        self.len
    }
}

impl FileHandle for CachedFileHandle {
    fn read_bytes(&self, range: Range<usize>) -> io::Result<OwnedBytes> {
        if range.start > range.end || range.end > self.len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "cached file range {}..{} out of bounds for length {}",
                    range.start, range.end, self.len
                ),
            ));
        }
        if range.start == range.end {
            return Ok(OwnedBytes::empty());
        }
        let mut buf = vec![0u8; range.end - range.start];
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileExt;
            let offset = u64::try_from(range.start)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "file offset overflow"))?;
            self.file.read_exact_at(&mut buf, offset)?;
        }
        #[cfg(not(unix))]
        {
            use std::io::{Read, Seek, SeekFrom};
            let offset = u64::try_from(range.start)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "file offset overflow"))?;
            let mut file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
            file.seek(SeekFrom::Start(offset))?;
            file.read_exact(&mut buf)?;
        }
        Ok(OwnedBytes::new(buf))
    }
}

/// Exclusive mode-`0600` staging file anchored inside a [`LocalIndexCache`].
///
/// Retains the open file descriptor (holding an OS advisory file lock so startup sweeps never
/// delete an active staging file) through writing and upload, eliminating pathname reopen TOCTOU.
pub(crate) struct StagingFile {
    name: String,
    file: File,
}

impl StagingFile {
    /// Staging entry filename (relative to the anchored space cache directory).
    #[must_use]
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    /// Mutable access to the open staging file descriptor.
    pub(crate) fn file_mut(&mut self) -> &mut File {
        &mut self.file
    }

    /// Duplicate the open staging descriptor (same inode, never reopening by pathname) for
    /// streaming upload.
    pub(crate) fn try_clone_file(&self) -> Result<File, StoreError> {
        self.file
            .try_clone()
            .map_err(|e| StoreError::Io(format!("dup staging `{}`: {e}", self.name)))
    }
}

struct CacheLifecycle {
    retired: bool,
    backend_dir: Option<CacheDirHandle>,
    space_dir: Option<CacheDirHandle>,
}

struct CacheInner {
    space_dir_path: PathBuf,
    schema_name: String,
    gate: Arc<RwLock<bool>>,
    lifecycle: RwLock<CacheLifecycle>,
}

/// On-disk plaintext cache for one PostgreSQL space's lexical index segments
/// (`<cache_root>/<backend>/<schema>/`, mode 0700).
#[derive(Clone)]
pub(crate) struct LocalIndexCache {
    inner: Arc<CacheInner>,
}

impl std::fmt::Debug for LocalIndexCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalIndexCache")
            .field("space_dir", &self.inner.space_dir_path)
            .field("schema", &self.inner.schema_name)
            .finish_non_exhaustive()
    }
}

impl LocalIndexCache {
    /// Open or create `<cache_root>/<backend_id>/<schema>/` with mode `0700` on Unix, anchoring
    /// every subsequent operation to validated directory descriptors and sweeping any abandoned
    /// `.tmp-*` staging files left by a prior crash.
    ///
    /// # Errors
    /// [`StoreError::Retired`] if `gate` is already retired; [`StoreError::Invalid`] on invalid
    /// `backend_id` or symlink; [`StoreError::Io`] on I/O failure.
    pub(crate) fn open(
        cache_root: &Path,
        backend_id: &str,
        schema: &SchemaName,
        gate: Arc<RwLock<bool>>,
    ) -> Result<Self, StoreError> {
        validate_backend_id(backend_id)?;
        let gate_guard = gate.read().unwrap_or_else(PoisonError::into_inner);
        if *gate_guard {
            return Err(StoreError::Retired { to: None });
        }
        let root_dir = CacheDirHandle::open_or_create_root(cache_root)?;
        let backend_dir = root_dir
            .walk_child_dir(backend_id, true)?
            .ok_or_else(|| StoreError::Io("failed to create backend cache dir".to_owned()))?;
        let space_dir = backend_dir
            .walk_child_dir(schema.as_str(), true)?
            .ok_or_else(|| StoreError::Io("failed to create space cache dir".to_owned()))?;
        space_dir.sweep_stale_staging();
        drop(gate_guard);

        let space_dir_path = cache_root.join(backend_id).join(schema.as_str());
        Ok(Self {
            inner: Arc::new(CacheInner {
                space_dir_path,
                schema_name: schema.as_str().to_owned(),
                gate,
                lifecycle: RwLock::new(CacheLifecycle {
                    retired: false,
                    backend_dir: Some(backend_dir),
                    space_dir: Some(space_dir),
                }),
            }),
        })
    }

    /// Path to `<cache_root>/<backend>/<schema>/`.
    #[must_use]
    pub(crate) fn space_dir(&self) -> &Path {
        &self.inner.space_dir_path
    }

    /// Whether this cache (or its space retirement gate) has been marked retired.
    #[must_use]
    pub(crate) fn is_retired(&self) -> bool {
        if *self
            .inner
            .gate
            .read()
            .unwrap_or_else(PoisonError::into_inner)
        {
            return true;
        }
        self.inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .retired
    }

    /// Check only the local cache lifecycle flag (caller already holds `gate.read()`).
    #[must_use]
    pub(crate) fn is_retired_local(&self) -> bool {
        self.inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .retired
    }

    /// Open a cached segment file as a file-backed [`FileHandle`] if present, refusing symbolic
    /// links, non-regular files, overly permissive modes, and retired spaces.
    ///
    /// # Errors
    /// [`StoreError::Retired`] if the space has been retired; [`StoreError::Corrupt`] if the
    /// entry is a symlink, non-regular file, or has group/other permissions; [`StoreError::Io`] on
    /// I/O error.
    pub(crate) fn open_cached_handle(
        &self,
        name: &str,
    ) -> Result<Option<Arc<dyn FileHandle>>, StoreError> {
        let gate_guard = self
            .inner
            .gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate_guard {
            return Err(StoreError::Retired { to: None });
        }
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if life.retired {
            return Err(StoreError::Retired { to: None });
        }
        let Some(dir) = &life.space_dir else {
            return Err(StoreError::Retired { to: None });
        };
        match dir.open_regular_0600(name)? {
            Some(file) => Ok(Some(Arc::new(CachedFileHandle::new(file, name)?))),
            None => Ok(None),
        }
    }

    /// Create an exclusive mode-`0600` staging file anchored in the space cache directory without
    /// ever recreating a retired directory.
    ///
    /// # Errors
    /// [`StoreError::Retired`] if retired; [`StoreError::Io`] on filesystem or RNG failure.
    pub(crate) fn create_staging_file(&self) -> Result<StagingFile, StoreError> {
        let gate_guard = self
            .inner
            .gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate_guard {
            return Err(StoreError::Retired { to: None });
        }
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if life.retired {
            return Err(StoreError::Retired { to: None });
        }
        let Some(dir) = &life.space_dir else {
            return Err(StoreError::Retired { to: None });
        };
        let mut rand = [0u8; 16];
        fill_random(&mut rand)?;
        let pid = std::process::id();
        let name = format!("{STAGING_PREFIX}{pid}-{}", encode_hex(&rand));
        let file = dir.create_staging_0600(&name)?;
        Ok(StagingFile { name, file })
    }

    /// Atomically publish a synced [`StagingFile`] as immutable segment file `target_name` while
    /// holding the shared retirement gate so publication never races retirement cleanup.
    ///
    /// # Errors
    /// [`StoreError::Retired`] if retired; [`StoreError::Corrupt`] if an existing target is not a
    /// regular mode-`0600` file; [`StoreError::Io`] on I/O failure.
    pub(crate) fn publish_staging_file(
        &self,
        staging: StagingFile,
        target_name: &str,
    ) -> Result<(), StoreError> {
        let gate_guard = self
            .inner
            .gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate_guard {
            self.discard_staging_unlocked(&staging.name);
            return Err(StoreError::Retired { to: None });
        }
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if life.retired {
            return Err(StoreError::Retired { to: None });
        }
        let Some(dir) = &life.space_dir else {
            return Err(StoreError::Retired { to: None });
        };
        // Refresh staging mtime to publication time before hard-linking so a slow segment upload
        // or download is never born already past `delete_grace`. On `EEXIST`, `staging` is
        // discarded and any pre-existing published file's mtime is untouched.
        let _ = staging.file.set_modified(SystemTime::now());
        let res = dir.publish_once_0600(&staging.name, target_name);
        drop(staging);
        res
    }

    /// Unlink an abandoned staging file by name (ignoring `NotFound`).
    pub(crate) fn discard_staging_file(&self, staging_name: &str) {
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(dir) = &life.space_dir {
            let _ = dir.unlink_entry(staging_name);
        }
    }

    fn discard_staging_unlocked(&self, staging_name: &str) {
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(dir) = &life.space_dir {
            let _ = dir.unlink_entry(staging_name);
        }
    }

    /// Write already-verified plaintext bytes once into `<space_dir>/<name>` (mode `0600`).
    #[cfg(test)]
    pub(crate) fn write_once(&self, name: &str, plaintext: &[u8]) -> Result<(), StoreError> {
        use std::io::Write;
        let mut staging = self.create_staging_file()?;
        if let Err(err) = staging
            .file_mut()
            .write_all(plaintext)
            .and_then(|()| staging.file_mut().sync_all())
        {
            let sname = staging.name().to_owned();
            drop(staging);
            self.discard_staging_file(&sname);
            return Err(StoreError::Io(format!(
                "write cached index file `{name}`: {err}"
            )));
        }
        self.publish_staging_file(staging, name)
    }

    /// Remove a single file from the local cache, ignoring `NotFound`.
    pub(crate) fn remove_file(&self, name: &str) {
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(dir) = &life.space_dir {
            let _ = dir.unlink_entry(name);
        }
    }

    /// Prune cached segment files absent from `managed` and `meta_live_files` whose modification
    /// time is at least `grace` old, returning the list of removed filenames so the caller can
    /// evict handle-cache entries.
    pub(crate) fn prune_stale_files(
        &self,
        managed: &HashSet<String>,
        meta_live_files: &HashSet<String>,
        grace: Duration,
    ) -> Vec<String> {
        let gate_guard = self
            .inner
            .gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate_guard {
            return Vec::new();
        }
        let life = self
            .inner
            .lifecycle
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if life.retired {
            return Vec::new();
        }
        let Some(dir) = &life.space_dir else {
            return Vec::new();
        };
        dir.prune_stale_files(managed, meta_live_files, grace)
    }

    /// Mark this space cache retired under the exclusive retirement gate, disable all subsequent
    /// cache reads and publications, and recursively delete `<space_dir>` via validated directory
    /// descriptors. Surfaces any non-`NotFound` removal error so callers can retry.
    ///
    /// # Errors
    /// [`StoreError::Io`] if deletion fails for a reason other than `NotFound`.
    #[cfg(test)]
    pub(crate) fn retire_and_remove_all(&self) -> Result<(), StoreError> {
        let mut gate_guard = self
            .inner
            .gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        *gate_guard = true;
        self.retire_and_remove_all_locked()
    }

    /// Same as [`Self::retire_and_remove_all`] when the caller already holds the exclusive write
    /// lock on `ctx.index_cache_gate`.
    pub(crate) fn retire_and_remove_all_locked(&self) -> Result<(), StoreError> {
        let mut life = self
            .inner
            .lifecycle
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        life.retired = true;
        if let Some(space_dir) = life.space_dir.take() {
            let res = space_dir.remove_contents_recursive();
            drop(space_dir);
            res?;
        }
        if let Some(backend_dir) = &life.backend_dir {
            backend_dir.remove_child_tree(&self.inner.schema_name)?;
        }
        Ok(())
    }
}

/// Delete one retired or moved space's local index cache directory
/// (`<cache_root>/<backend_id>/<schema>/`), ignoring `NotFound` and anchoring traversal to
/// validated directory descriptors (phase 6 specification, section 4.8).
///
/// # Errors
/// [`StoreError::Invalid`] if `backend_id` is invalid or a path component is a symlink;
/// [`StoreError::Io`] on removal failure.
pub fn remove_space_index_cache(
    cache_root: &Path,
    backend_id: &str,
    schema: &SchemaName,
) -> Result<(), StoreError> {
    validate_backend_id(backend_id)?;
    let Some(root_dir) = CacheDirHandle::open_existing_root(cache_root)? else {
        return Ok(());
    };
    let Some(backend_dir) = root_dir.walk_child_dir(backend_id, false)? else {
        return Ok(());
    };
    backend_dir.remove_child_tree(schema.as_str())
}

/// Remove every subdirectory or entry under `<cache_root>/<backend_id>/` whose name is not a
/// registered active [`SchemaName`] in `registered_schemas` (section 4.8 startup cleanup).
///
/// Returns the sorted names of removed entries. Never follows symbolic links.
///
/// # Errors
/// [`StoreError::Invalid`] if `backend_id` is invalid or `<cache_root>/<backend_id>` is a
/// symlink; [`StoreError::Io`] on filesystem failure.
pub fn cleanup_unregistered_index_caches(
    cache_root: &Path,
    backend_id: &str,
    registered_schemas: &HashSet<SchemaName>,
) -> Result<Vec<String>, StoreError> {
    validate_backend_id(backend_id)?;
    let Some(root_dir) = CacheDirHandle::open_existing_root(cache_root)? else {
        return Ok(Vec::new());
    };
    let Some(backend_dir) = root_dir.walk_child_dir(backend_id, false)? else {
        return Ok(Vec::new());
    };

    let entries = backend_dir.list_entry_names()?;
    let mut removed = Vec::new();
    for name_str in entries {
        let is_registered = SchemaName::parse(&name_str)
            .ok()
            .is_some_and(|s| registered_schemas.contains(&s));
        if is_registered {
            continue;
        }
        backend_dir.remove_child_tree(&name_str)?;
        removed.push(name_str);
    }
    removed.sort();
    Ok(removed)
}

/// Query active (non-retired) schemas from `umbel_meta.spaces` on `pool` and remove any local
/// index cache directory under `<cache_root>/<backend_id>/` whose schema is no longer registered
/// or has been retired (section 4.8 startup cleanup).
///
/// # Errors
/// [`StoreError::Invalid`] if called from an async task or `backend_id` is invalid; database or
/// filesystem errors.
pub fn cleanup_unregistered_index_caches_from_db(
    cache_root: &Path,
    backend_id: &str,
    pool: &PgPool,
) -> Result<Vec<String>, StoreError> {
    umbel_store::blocking::check()?;
    validate_backend_id(backend_id)?;
    let registered = load_active_registered_schemas(pool)?;
    cleanup_unregistered_index_caches(cache_root, backend_id, &registered)
}

/// Startup hook invoked by [`super::PgIndex::open_with_delete_grace`]: if `current_schema` is
/// registered as active in `umbel_meta.spaces`, automatically sweep any sibling directories under
/// `<cache_root>/<backend_id>/` whose schema is no longer registered or has been retired.
pub(crate) fn cleanup_unregistered_siblings_on_startup(
    cache_root: &Path,
    backend_id: &str,
    current_schema: &SchemaName,
    pool: &PgPool,
) -> Result<Vec<String>, StoreError> {
    let registered = load_active_registered_schemas(pool)?;
    if !registered.contains(current_schema) {
        return Ok(Vec::new());
    }
    cleanup_unregistered_index_caches(cache_root, backend_id, &registered)
}

fn load_active_registered_schemas(pool: &PgPool) -> Result<HashSet<SchemaName>, StoreError> {
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let rows = tx
            .query(
                "SELECT schema_name FROM umbel_meta.spaces WHERE retired_move_id IS NULL",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let mut set = HashSet::with_capacity(rows.len());
        for row in rows {
            let name: String = row.get(0);
            if let Ok(schema) = SchemaName::parse(&name) {
                set.insert(schema);
            }
        }
        Ok(set)
    })
}

#[cfg(unix)]
fn verify_regular_0600(file: &File, label: &str) -> Result<(), StoreError> {
    use std::os::unix::fs::PermissionsExt;
    let meta = file
        .metadata()
        .map_err(|e| StoreError::Io(format!("fstat cached `{label}`: {e}")))?;
    if !meta.is_file() {
        return Err(StoreError::Corrupt(format!(
            "cached index path `{label}` is not a regular file"
        )));
    }
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(StoreError::Corrupt(format!(
            "cached index file `{label}` has overly permissive mode {mode:04o} (expected 0600)"
        )));
    }
    Ok(())
}

#[cfg(not(unix))]
fn verify_regular_0600(file: &File, label: &str) -> Result<(), StoreError> {
    let meta = file
        .metadata()
        .map_err(|e| StoreError::Io(format!("stat cached `{label}`: {e}")))?;
    if !meta.is_file() {
        return Err(StoreError::Corrupt(format!(
            "cached index path `{label}` is not a regular file"
        )));
    }
    Ok(())
}

#[cfg(unix)]
fn map_errno(path: &Path, err: rustix::io::Errno) -> StoreError {
    use rustix::io::Errno;
    match err {
        Errno::LOOP | Errno::NOTDIR => StoreError::Invalid(format!(
            "index cache path `{}` is a symbolic link or not a directory: {err}",
            path.display()
        )),
        _ => StoreError::Io(format!("index cache `{}`: {err}", path.display())),
    }
}

#[cfg(unix)]
pub(crate) struct CacheDirHandle {
    pub(crate) fd: rustix::fd::OwnedFd,
}

#[cfg(unix)]
impl CacheDirHandle {
    pub(crate) fn open_or_create_root(path: &Path) -> Result<Self, StoreError> {
        Self::open_root_inner(path, true)?.ok_or_else(|| {
            StoreError::Io(format!("failed to open cache root `{}`", path.display()))
        })
    }

    fn open_existing_root(path: &Path) -> Result<Option<Self>, StoreError> {
        Self::open_root_inner(path, false)
    }

    fn open_root_inner(path: &Path, create: bool) -> Result<Option<Self>, StoreError> {
        use rustix::fs::{CWD, Mode, OFlags, fchmod, fsync, mkdirat, openat};
        use rustix::io::Errno;

        let is_abs = path.is_absolute();
        let mut cur_fd = openat(
            CWD,
            if is_abs { "/" } else { "." },
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| map_errno(path, e))?;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut saw_normal = false;
        for comp in path.components() {
            match comp {
                Component::RootDir | Component::CurDir => continue,
                Component::ParentDir | Component::Prefix(_) => {
                    return Err(StoreError::invalid(format!(
                        "index cache root `{}` must not contain `..` components",
                        path.display()
                    )));
                }
                Component::Normal(seg) => {
                    let is_first = !saw_normal;
                    saw_normal = true;
                    let next = match openat(&cur_fd, seg, dir_flags, Mode::empty()) {
                        Ok(fd) => fd,
                        Err(Errno::NOENT) if create => {
                            match mkdirat(&cur_fd, seg, Mode::RWXU) {
                                Ok(()) | Err(Errno::EXIST) => {}
                                Err(e) => return Err(map_errno(path, e)),
                            }
                            let fd = openat(&cur_fd, seg, dir_flags, Mode::empty())
                                .map_err(|e| map_errno(path, e))?;
                            fchmod(&fd, Mode::RWXU).map_err(|e| {
                                StoreError::Io(format!("chmod 0700 `{}`: {e}", path.display()))
                            })?;
                            let _ = fsync(&cur_fd);
                            fd
                        }
                        Err(Errno::NOENT) => return Ok(None),
                        #[cfg(target_os = "macos")]
                        Err(Errno::LOOP | Errno::NOTDIR)
                            if is_abs
                                && is_first
                                && matches!(seg.to_str(), Some("var" | "tmp" | "etc")) =>
                        {
                            // macOS mounts `/var`, `/tmp`, and `/etc` as OS-managed root symlinks
                            // into `/private/*`; walk `/private/<seg>` with `O_NOFOLLOW`.
                            let priv_fd = openat(&cur_fd, "private", dir_flags, Mode::empty())
                                .map_err(|e| map_errno(path, e))?;
                            openat(&priv_fd, seg, dir_flags, Mode::empty())
                                .map_err(|e| map_errno(path, e))?
                        }
                        Err(err) => {
                            let _ = is_first;
                            return Err(map_errno(path, err));
                        }
                    };
                    cur_fd = next;
                }
            }
        }
        if !saw_normal {
            return Err(StoreError::invalid(format!(
                "index cache root `{}` must name a directory",
                path.display()
            )));
        }
        if create {
            fchmod(&cur_fd, Mode::RWXU)
                .map_err(|e| StoreError::Io(format!("chmod 0700 `{}`: {e}", path.display())))?;
        }
        Ok(Some(Self { fd: cur_fd }))
    }

    pub(crate) fn walk_child_dir(
        &self,
        name: &str,
        create: bool,
    ) -> Result<Option<Self>, StoreError> {
        use rustix::fs::{Mode, OFlags, fchmod, fsync, mkdirat, openat};
        use rustix::io::Errno;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let fd = match openat(&self.fd, name, dir_flags, Mode::empty()) {
            Ok(fd) => {
                if create {
                    fchmod(&fd, Mode::RWXU)
                        .map_err(|e| StoreError::Io(format!("chmod 0700 `{name}`: {e}")))?;
                }
                fd
            }
            Err(Errno::NOENT) if create => {
                match mkdirat(&self.fd, name, Mode::RWXU) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(e) => return Err(map_errno(Path::new(name), e)),
                }
                let fd = openat(&self.fd, name, dir_flags, Mode::empty())
                    .map_err(|e| map_errno(Path::new(name), e))?;
                fchmod(&fd, Mode::RWXU)
                    .map_err(|e| StoreError::Io(format!("chmod 0700 `{name}`: {e}")))?;
                let _ = fsync(&self.fd);
                fd
            }
            Err(Errno::NOENT) => return Ok(None),
            Err(err) => return Err(map_errno(Path::new(name), err)),
        };
        Ok(Some(Self { fd }))
    }

    fn open_regular_0600(&self, name: &str) -> Result<Option<File>, StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        use rustix::io::Errno;

        let fd = match openat(
            &self.fd,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(Errno::LOOP) => {
                return Err(StoreError::Corrupt(format!(
                    "cached index file `{name}` is a symbolic link"
                )));
            }
            Err(err) => {
                return Err(StoreError::Io(format!("open cached `{name}`: {err}")));
            }
        };
        let file = File::from(fd);
        verify_regular_0600(&file, name)?;
        Ok(Some(file))
    }

    fn open_sweep_lock(&self) -> Result<File, StoreError> {
        use rustix::fs::{Mode, OFlags, fchmod, openat};
        let fd = openat(
            &self.fd,
            SWEEP_LOCK_FILE,
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .map_err(|e| StoreError::Io(format!("open cache sweep lock: {e}")))?;
        fchmod(&fd, Mode::RUSR | Mode::WUSR)
            .map_err(|e| StoreError::Io(format!("chmod 0600 cache sweep lock: {e}")))?;
        let file = File::from(fd);
        verify_regular_0600(&file, SWEEP_LOCK_FILE)?;
        Ok(file)
    }

    fn create_staging_0600(&self, name: &str) -> Result<File, StoreError> {
        use rustix::fs::{Mode, OFlags, fchmod, openat};

        // Hold shared lock on `.cache-sweep.lock` across creation -> `file.lock()` so a concurrent
        // startup sweep (which takes the exclusive lock) cannot observe or unlink an unlocked
        // newly-created `.tmp-*` entry.
        let sweep_guard = self.open_sweep_lock()?;
        sweep_guard
            .lock_shared()
            .map_err(|e| StoreError::Io(format!("shared-lock cache sweep lock: {e}")))?;
        let sweep_guard = HeldSweepLock(sweep_guard);

        let fd = openat(
            &self.fd,
            name,
            OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .map_err(|e| StoreError::Io(format!("create staging `{name}`: {e}")))?;
        fchmod(&fd, Mode::RUSR | Mode::WUSR)
            .map_err(|e| StoreError::Io(format!("chmod 0600 staging `{name}`: {e}")))?;
        let file = File::from(fd);
        file.lock()
            .map_err(|e| StoreError::Io(format!("lock staging `{name}`: {e}")))?;
        drop(sweep_guard);
        Ok(file)
    }

    fn publish_once_0600(&self, staging_name: &str, target_name: &str) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, fsync, linkat, unlinkat};
        use rustix::io::Errno;

        let link_res = linkat(
            &self.fd,
            staging_name,
            &self.fd,
            target_name,
            AtFlags::empty(),
        );
        let _ = unlinkat(&self.fd, staging_name, AtFlags::empty());
        match link_res {
            Ok(()) => {
                let _ = fsync(&self.fd);
                Ok(())
            }
            Err(Errno::EXIST) => match self.open_regular_0600(target_name)? {
                Some(_) => Ok(()),
                None => Err(StoreError::Io(format!(
                    "cached index target `{target_name}` vanished after EEXIST"
                ))),
            },
            Err(err) => Err(StoreError::Io(format!(
                "publish cached index file `{target_name}`: {err}"
            ))),
        }
    }

    fn unlink_entry(&self, name: &str) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, unlinkat};
        use rustix::io::Errno;

        match unlinkat(&self.fd, name, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(err) => Err(StoreError::Io(format!("unlink `{name}`: {err}"))),
        }
    }

    pub(crate) fn list_entry_names(&self) -> Result<Vec<String>, StoreError> {
        use rustix::fs::{Dir, Mode, OFlags, openat};
        use rustix::io::Errno;

        let dup = match openat(
            &self.fd,
            ".",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            // A concurrently unlinked directory returns ENOENT when reopening "."; treat it as empty.
            Err(Errno::NOENT) => return Ok(Vec::new()),
            Err(e) => {
                return Err(StoreError::Io(format!(
                    "reopen cache dir fd for listing: {e}"
                )));
            }
        };
        let mut dir = Dir::new(dup).map_err(|e| StoreError::Io(format!("read cache dir: {e}")))?;
        let mut names = Vec::new();
        for entry in &mut dir {
            let entry = entry.map_err(|e| StoreError::Io(format!("read cache entry: {e}")))?;
            let bytes = entry.file_name().to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            let name = String::from_utf8_lossy(bytes).into_owned();
            names.push(name);
        }
        Ok(names)
    }

    fn sweep_stale_staging(&self) {
        use rustix::fs::{AtFlags, Mode, OFlags, openat, unlinkat};

        let Ok(sweep_guard) = self.open_sweep_lock() else {
            return;
        };
        if sweep_guard.try_lock().is_err() {
            // Another opener or stager is mid-create; skip sweeping safely.
            return;
        }
        let sweep_guard = HeldSweepLock(sweep_guard);
        let Ok(names) = self.list_entry_names() else {
            return;
        };
        for name in names {
            if !name.starts_with(STAGING_PREFIX) {
                continue;
            }
            let Ok(fd) = openat(
                &self.fd,
                name.as_str(),
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            ) else {
                continue;
            };
            let file = File::from(fd);
            if file.try_lock().is_ok() {
                let _ = unlinkat(&self.fd, name.as_str(), AtFlags::empty());
            }
        }
        drop(sweep_guard);
    }

    fn prune_stale_files(
        &self,
        managed: &HashSet<String>,
        meta_live_files: &HashSet<String>,
        grace: Duration,
    ) -> Vec<String> {
        use rustix::fs::{AtFlags, FileType, statat, unlinkat};

        let Ok(names) = self.list_entry_names() else {
            return Vec::new();
        };
        let now = SystemTime::now();
        let mut removed = Vec::new();
        for name in names {
            if name.starts_with(STAGING_PREFIX)
                || name == SWEEP_LOCK_FILE
                || managed.contains(&name)
                || meta_live_files.contains(&name)
            {
                continue;
            }
            let Ok(st) = statat(&self.fd, name.as_str(), AtFlags::SYMLINK_NOFOLLOW) else {
                continue;
            };
            if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile {
                continue;
            }
            let mtime_secs = u64::try_from(st.st_mtime).unwrap_or(0);
            let mtime_nanos = u32::try_from(st.st_mtime_nsec).unwrap_or(0);
            let mtime = SystemTime::UNIX_EPOCH + Duration::new(mtime_secs, mtime_nanos);
            let age = now.duration_since(mtime).unwrap_or(Duration::ZERO);
            if age >= grace && unlinkat(&self.fd, name.as_str(), AtFlags::empty()).is_ok() {
                removed.push(name);
            }
        }
        removed
    }

    fn remove_contents_recursive(&self) -> Result<(), StoreError> {
        let names = self.list_entry_names()?;
        for name in names {
            self.remove_child_tree(&name)?;
        }
        Ok(())
    }

    pub(crate) fn remove_child_tree(&self, name: &str) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, FileType, Mode, OFlags, openat, statat, unlinkat};
        use rustix::io::Errno;

        let st = match statat(&self.fd, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => st,
            Err(Errno::NOENT) => return Ok(()),
            Err(err) => return Err(StoreError::Io(format!("stat cache entry `{name}`: {err}"))),
        };
        if FileType::from_raw_mode(st.st_mode) != FileType::Directory {
            match unlinkat(&self.fd, name, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => return Ok(()),
                Err(err) => {
                    return Err(StoreError::Io(format!(
                        "unlink cache entry `{name}`: {err}"
                    )));
                }
            }
        }
        match openat(
            &self.fd,
            name,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(child_fd) => {
                let child = Self { fd: child_fd };
                child.remove_contents_recursive()?;
                drop(child);
            }
            Err(Errno::NOENT) => return Ok(()),
            Err(Errno::LOOP | Errno::NOTDIR) => match unlinkat(&self.fd, name, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => return Ok(()),
                Err(err) => {
                    return Err(StoreError::Io(format!(
                        "unlink replaced cache entry `{name}`: {err}"
                    )));
                }
            },
            Err(err) => {
                return Err(StoreError::Io(format!("open cache subdir `{name}`: {err}")));
            }
        }
        match unlinkat(&self.fd, name, AtFlags::REMOVEDIR) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(err) => Err(StoreError::Io(format!("rmdir cache `{name}`: {err}"))),
        }
    }
}

#[cfg(not(unix))]
pub(crate) struct CacheDirHandle {
    pub(crate) path: PathBuf,
}

#[cfg(not(unix))]
impl CacheDirHandle {
    pub(crate) fn open_or_create_root(path: &Path) -> Result<Self, StoreError> {
        std::fs::create_dir_all(path)
            .map_err(|e| StoreError::Io(format!("create cache root `{}`: {e}", path.display())))?;
        Ok(Self {
            path: path.to_path_buf(),
        })
    }

    fn open_existing_root(path: &Path) -> Result<Option<Self>, StoreError> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_dir() && !meta.file_type().is_symlink() => {
                Ok(Some(Self {
                    path: path.to_path_buf(),
                }))
            }
            Ok(_) => Err(StoreError::Invalid(format!(
                "index cache root `{}` is not a directory",
                path.display()
            ))),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(StoreError::Io(format!("stat `{}`: {e}", path.display()))),
        }
    }

    pub(crate) fn walk_child_dir(
        &self,
        name: &str,
        create: bool,
    ) -> Result<Option<Self>, StoreError> {
        let child = self.path.join(name);
        match std::fs::symlink_metadata(&child) {
            Ok(meta) if meta.file_type().is_dir() && !meta.file_type().is_symlink() => {
                Ok(Some(Self { path: child }))
            }
            Ok(_) => Err(StoreError::Invalid(format!(
                "index cache path `{}` is not a directory",
                child.display()
            ))),
            Err(e) if e.kind() == io::ErrorKind::NotFound && create => {
                std::fs::create_dir_all(&child)
                    .map_err(|e| StoreError::Io(format!("create `{}`: {e}", child.display())))?;
                Ok(Some(Self { path: child }))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(StoreError::Io(format!("stat `{}`: {e}", child.display()))),
        }
    }

    fn open_regular_0600(&self, name: &str) -> Result<Option<File>, StoreError> {
        let p = self.path.join(name);
        let meta = match std::fs::symlink_metadata(&p) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(StoreError::Io(format!("stat `{}`: {e}", p.display()))),
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(StoreError::Corrupt(format!(
                "cached index path `{}` is not a regular file",
                p.display()
            )));
        }
        let file =
            File::open(&p).map_err(|e| StoreError::Io(format!("open `{}`: {e}", p.display())))?;
        verify_regular_0600(&file, name)?;
        Ok(Some(file))
    }

    fn create_staging_0600(&self, name: &str) -> Result<File, StoreError> {
        let sweep_lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path.join(SWEEP_LOCK_FILE))
            .map_err(|e| StoreError::Io(format!("open cache sweep lock: {e}")))?;
        sweep_lock
            .lock_shared()
            .map_err(|e| StoreError::Io(format!("shared-lock cache sweep lock: {e}")))?;
        let sweep_lock = HeldSweepLock(sweep_lock);
        let p = self.path.join(name);
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&p)
            .map_err(|e| StoreError::Io(format!("create staging `{}`: {e}", p.display())))?;
        file.lock()
            .map_err(|e| StoreError::Io(format!("lock staging `{name}`: {e}")))?;
        drop(sweep_lock);
        Ok(file)
    }

    fn publish_once_0600(&self, staging_name: &str, target_name: &str) -> Result<(), StoreError> {
        let src = self.path.join(staging_name);
        let dst = self.path.join(target_name);
        let res = std::fs::hard_link(&src, &dst);
        let _ = std::fs::remove_file(&src);
        match res {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let _ = self.open_regular_0600(target_name)?;
                Ok(())
            }
            Err(e) => Err(StoreError::Io(format!("publish `{target_name}`: {e}"))),
        }
    }

    pub(super) fn unlink_entry(&self, name: &str) -> Result<(), StoreError> {
        match std::fs::remove_file(self.path.join(name)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(StoreError::Io(format!("unlink `{name}`: {e}"))),
        }
    }

    pub(crate) fn list_entry_names(&self) -> Result<Vec<String>, StoreError> {
        let mut names = Vec::new();
        let entries = match std::fs::read_dir(&self.path) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => {
                return Err(StoreError::Io(format!(
                    "read dir `{}`: {e}",
                    self.path.display()
                )));
            }
        };
        for entry in entries {
            let entry = entry.map_err(|e| StoreError::Io(format!("read dir entry: {e}")))?;
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        Ok(names)
    }

    fn sweep_stale_staging(&self) {
        let Ok(sweep_lock) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path.join(SWEEP_LOCK_FILE))
        else {
            return;
        };
        if sweep_lock.try_lock().is_err() {
            return;
        }
        let sweep_lock = HeldSweepLock(sweep_lock);
        if let Ok(names) = self.list_entry_names() {
            for name in names {
                if name.starts_with(STAGING_PREFIX)
                    && let Ok(f) = File::open(self.path.join(&name))
                    && f.try_lock().is_ok()
                {
                    drop(f);
                    let _ = std::fs::remove_file(self.path.join(&name));
                }
            }
        }
        drop(sweep_lock);
    }

    fn prune_stale_files(
        &self,
        managed: &HashSet<String>,
        meta_live_files: &HashSet<String>,
        grace: Duration,
    ) -> Vec<String> {
        let mut removed = Vec::new();
        let now = SystemTime::now();
        if let Ok(names) = self.list_entry_names() {
            for name in names {
                if name.starts_with(STAGING_PREFIX)
                    || name == SWEEP_LOCK_FILE
                    || managed.contains(&name)
                    || meta_live_files.contains(&name)
                {
                    continue;
                }
                let p = self.path.join(&name);
                if let Ok(meta) = std::fs::symlink_metadata(&p)
                    && meta.file_type().is_file()
                    && let Ok(mtime) = meta.modified()
                    && now.duration_since(mtime).unwrap_or(Duration::ZERO) >= grace
                    && std::fs::remove_file(&p).is_ok()
                {
                    removed.push(name);
                }
            }
        }
        removed
    }

    fn remove_contents_recursive(&self) -> Result<(), StoreError> {
        for name in self.list_entry_names()? {
            self.remove_child_tree(&name)?;
        }
        Ok(())
    }

    pub(crate) fn remove_child_tree(&self, name: &str) -> Result<(), StoreError> {
        let p = self.path.join(name);
        let meta = match std::fs::symlink_metadata(&p) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(StoreError::Io(format!("stat `{}`: {e}", p.display()))),
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return self.unlink_entry(name);
        }
        let child = Self { path: p.clone() };
        child.remove_contents_recursive()?;
        match std::fs::remove_dir(&p) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(StoreError::Io(format!("rmdir `{}`: {e}", p.display()))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_index_file_names() {
        assert_eq!(
            validate_index_file_name(Path::new("meta.json")).unwrap(),
            "meta.json"
        );
        assert_eq!(
            validate_index_file_name(Path::new(".managed.json")).unwrap(),
            ".managed.json"
        );
        assert_eq!(
            validate_index_file_name(Path::new("0123456789abcdef.store")).unwrap(),
            "0123456789abcdef.store"
        );
        for bad in [
            "",
            ".",
            "..",
            "../meta.json",
            "sub/file",
            "/abs/file",
            ".tmp-1234",
        ] {
            assert!(
                validate_index_file_name(Path::new(bad)).is_err(),
                "expected `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn cache_enforces_0700_0600_range_handle_stale_sweep_and_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let s1 = SchemaName::for_space(&[0x11u8; 32], "alpha");
        let s2 = SchemaName::for_space(&[0x11u8; 32], "beta");

        let g1 = Arc::new(RwLock::new(false));
        let g2 = Arc::new(RwLock::new(false));
        let c1 = LocalIndexCache::open(root.path(), "main", &s1, Arc::clone(&g1)).unwrap();
        let c2 = LocalIndexCache::open(root.path(), "main", &s2, Arc::clone(&g2)).unwrap();
        c1.write_once("seg-a.store", b"hello world").unwrap();
        c2.write_once("seg-b.store", b"world").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(c1.space_dir())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o700);
            let fmode = std::fs::metadata(c1.space_dir().join("seg-a.store"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(fmode, 0o600);
        }

        let handle = c1.open_cached_handle("seg-a.store").unwrap().unwrap();
        assert_eq!(handle.len(), 11);
        assert_eq!(handle.read_bytes(0..5).unwrap().as_slice(), b"hello");
        assert_eq!(handle.read_bytes(6..11).unwrap().as_slice(), b"world");
        assert!(handle.read_bytes(5..5).unwrap().is_empty());

        // An unlocked `.tmp-*` file left by a crash is swept on reopen; a live locked one is kept.
        let orphan = c1.space_dir().join(".tmp-99999-deadbeef");
        std::fs::write(&orphan, b"stale").unwrap();
        let active_staging = c1.create_staging_file().unwrap();
        let active_name = active_staging.name().to_owned();
        let _reopened = LocalIndexCache::open(root.path(), "main", &s1, Arc::clone(&g1)).unwrap();
        assert!(!orphan.exists(), "abandoned .tmp-* must be swept on open");
        assert!(
            c1.space_dir().join(&active_name).exists(),
            "locked active staging file must not be swept"
        );
        drop(active_staging);
        c1.discard_staging_file(&active_name);

        // Overly permissive mode on a cached file is rejected with Corrupt.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                c1.space_dir().join("seg-a.store"),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
            assert!(matches!(
                c1.open_cached_handle("seg-a.store"),
                Err(StoreError::Corrupt(_))
            ));
            std::fs::set_permissions(
                c1.space_dir().join("seg-a.store"),
                std::fs::Permissions::from_mode(0o600),
            )
            .unwrap();
        }

        // Holding `.cache-sweep.lock` shared prevents a concurrent reopen sweep from racing a
        // newly-created staging file before its own flock is acquired.
        {
            let lock_path = c1.space_dir().join(SWEEP_LOCK_FILE);
            let sweep_lock = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(&lock_path)
                .unwrap();
            sweep_lock.lock_shared().unwrap();
            // Released explicitly, as `HeldSweepLock` does: a child a concurrent test forks
            // could otherwise keep it past the drop (#4071).
            let sweep_lock = HeldSweepLock(sweep_lock);
            let race_tmp = c1.space_dir().join(".tmp-in-flight-race");
            std::fs::write(&race_tmp, b"staging").unwrap();
            let _c1_reopen =
                LocalIndexCache::open(root.path(), "main", &s1, Arc::new(RwLock::new(false)))
                    .unwrap();
            assert!(
                race_tmp.exists(),
                "sweep must skip staging files while `.cache-sweep.lock` is held shared"
            );
            drop(sweep_lock);
            let _c1_reopen2 =
                LocalIndexCache::open(root.path(), "main", &s1, Arc::new(RwLock::new(false)))
                    .unwrap();
            assert!(
                !race_tmp.exists(),
                "unlocked abandoned staging file must be swept once `.cache-sweep.lock` is free"
            );
        }

        let mut registered = HashSet::new();
        registered.insert(s1.clone());
        let removed = cleanup_unregistered_index_caches(root.path(), "main", &registered).unwrap();
        assert_eq!(removed, vec![s2.as_str().to_owned()]);
        assert!(c1.space_dir().exists());
        assert!(!c2.space_dir().exists());

        // Retiring c1 removes its directory and blocks subsequent staging/reads.
        c1.retire_and_remove_all().unwrap();
        assert!(!c1.space_dir().exists());
        assert!(matches!(
            c1.open_cached_handle("seg-a.store"),
            Err(StoreError::Retired { .. })
        ));
        assert!(matches!(
            c1.create_staging_file(),
            Err(StoreError::Retired { .. })
        ));
    }
}
