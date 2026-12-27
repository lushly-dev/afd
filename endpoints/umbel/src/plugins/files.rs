//! The files of one plugin, confined to its root.
//!
//! A manifest names schemas, a component, packs and skills by relative path. [`PluginFiles`] is
//! how the loader reads them: [`DirFiles`] over a directory, and [`AssetFiles`] over the assets a
//! compiled plugin embeds. Every path stays inside the root: no `..`, no absolute path,
//! and symlinks are resolved and checked.

use std::borrow::Cow;
use std::fs;
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};

use umbel_sdk::Asset;

/// Read access to the files of one plugin by relative path.
pub trait PluginFiles {
    /// The bytes of the file at `rel`.
    ///
    /// # Errors
    /// A sentence saying why the path cannot be read: it escapes the root, is missing, or is not
    /// a file.
    fn read(&self, rel: &str) -> Result<Vec<u8>, String> {
        self.read_up_to(rel, u64::MAX)
    }
    /// The bytes of the file at `rel`, of which no more than `most` are taken in, whatever size it
    /// had when it was listed.
    ///
    /// # Errors
    /// The same sentences as [`read`](Self::read), or that the file holds more than `most` bytes.
    fn read_up_to(&self, rel: &str, most: u64) -> Result<Vec<u8>, String>;
    /// The size in bytes of the file at `rel`.
    ///
    /// # Errors
    /// The same sentences as [`read`](Self::read).
    fn len(&self, rel: &str) -> Result<u64, String>;
    /// Whether `rel` is a file inside the root.
    fn is_file(&self, rel: &str) -> bool;
    /// Whether `rel` is a directory inside the root.
    fn is_dir(&self, rel: &str) -> bool;
    /// Whether nothing is at `rel` any more, which one that cannot be read is not.
    fn is_gone(&self, rel: &str) -> bool {
        !self.is_dir(rel) && !self.is_file(rel)
    }
    /// Every file under the directory `rel`, as paths relative to `rel` with `/` separators, in
    /// byte order, and their total size.
    ///
    /// # Errors
    /// A sentence saying why `rel` is not a directory inside the root, which of `limits` it passes,
    /// or which link under it leaves the root or links back to a directory that leads to it.
    fn list(&self, rel: &str, limits: ListLimits) -> Result<Listing, String>;
}

/// At most this many folders inside one another under a listed directory, counted through links.
pub const MAX_FOLDER_DEPTH: usize = 32;

/// How much one listing may take in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListLimits {
    /// At most this many files and, in a directory, as many folders. One reached by several links
    /// counts each time.
    pub entries: usize,
    /// At most this many bytes in all the files.
    pub bytes: u64,
}

/// The files a listing found.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct Listing {
    /// Their paths relative to the listed directory, with `/` separators, in byte order.
    pub names: Vec<String>,
    /// The total size of every file counted, one a link reaches outside the directory included.
    pub bytes: u64,
}

/// What a listing has taken in so far, held to its limits as it goes.
struct Tally {
    limits: ListLimits,
    files: usize,
    folders: usize,
    found: Listing,
}

impl Tally {
    fn new(limits: ListLimits) -> Self {
        Self {
            limits,
            files: 0,
            folders: 0,
            found: Listing::default(),
        }
    }

    fn folder(&mut self) -> Result<(), String> {
        self.folders += 1;
        if self.folders > self.limits.entries {
            return Err(format!("holds more than {} folders", self.limits.entries));
        }
        Ok(())
    }

    fn file(&mut self, bytes: u64) -> Result<(), String> {
        self.files += 1;
        if self.files > self.limits.entries {
            return Err(format!("holds more than {} files", self.limits.entries));
        }
        self.found.bytes = self.found.bytes.saturating_add(bytes);
        if self.found.bytes > self.limits.bytes {
            return Err(format!("holds more than {} bytes", self.limits.bytes));
        }
        Ok(())
    }

    fn done(mut self) -> Listing {
        self.found.names.sort();
        self.found
    }
}

/// Join `name` under `root` (`.` for the root itself), as a relative path of [`PluginFiles`].
pub(crate) fn join_path(root: &str, name: &str) -> String {
    let root = root.trim_end_matches('/');
    if root == "." {
        name.to_owned()
    } else {
        format!("{root}/{name}")
    }
}

/// Paths of `files` under `root`, as [`PluginFiles::list`] finds them under `limits`.
pub(crate) fn listed_paths(
    files: &dyn PluginFiles,
    root: &str,
    limits: ListLimits,
) -> Result<Vec<String>, String> {
    Ok(files
        .list(root, limits)?
        .names
        .into_iter()
        .map(|name| join_path(root, &name))
        .collect())
}

/// Why `rel` is not a path that stays inside a plugin root, judged by its text alone.
pub(crate) fn lexical_problem(rel: &str) -> Option<&'static str> {
    if rel.is_empty() {
        return Some("is empty");
    }
    if rel.contains('\\') || rel.contains('\0') {
        return Some("must use / separators and no NUL");
    }
    let path = Path::new(rel);
    if path.is_absolute() || rel.starts_with('/') {
        return Some("must be relative to the plugin root, not absolute");
    }
    for component in path.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => return Some("must not contain `..`"),
            Component::RootDir | Component::Prefix(_) => {
                return Some("must be relative to the plugin root, not absolute");
            }
        }
    }
    None
}

/// `bytes`, read from `rel`, unless they are more than `most`; borrowed ones are copied only then.
fn within(rel: &str, most: u64, bytes: Cow<'_, [u8]>) -> Result<Vec<u8>, String> {
    if bytes.len() as u64 > most {
        return Err(format!("`{rel}` holds more than {most} bytes"));
    }
    Ok(bytes.into_owned())
}

/// The files under one directory.
#[derive(Debug, Clone)]
pub struct DirFiles {
    root: PathBuf,
}

impl DirFiles {
    /// The files under `root`, which must exist.
    ///
    /// # Errors
    /// The I/O error of resolving `root`.
    pub fn new(root: impl AsRef<Path>) -> std::io::Result<Self> {
        Ok(Self {
            root: fs::canonicalize(root)?,
        })
    }

    /// The resolved root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    fn resolve(&self, rel: &str) -> Result<PathBuf, String> {
        if let Some(problem) = lexical_problem(rel) {
            return Err(format!("`{rel}` {problem}"));
        }
        let resolved = fs::canonicalize(self.root.join(rel))
            .map_err(|error| format!("`{rel}` cannot be read: {error}"))?;
        if resolved.starts_with(&self.root) {
            Ok(resolved)
        } else {
            Err(format!("`{rel}` leaves the plugin root through a symlink"))
        }
    }
}

impl PluginFiles for DirFiles {
    fn read_up_to(&self, rel: &str, most: u64) -> Result<Vec<u8>, String> {
        let path = self.resolve(rel)?;
        if !path.is_file() {
            return Err(format!("`{rel}` is not a file"));
        }
        let mut bytes = Vec::new();
        fs::File::open(&path)
            .and_then(|file| file.take(most.saturating_add(1)).read_to_end(&mut bytes))
            .map_err(|error| format!("`{rel}` cannot be read: {error}"))?;
        within(rel, most, Cow::Owned(bytes))
    }

    fn len(&self, rel: &str) -> Result<u64, String> {
        let path = self.resolve(rel)?;
        if !path.is_file() {
            return Err(format!("`{rel}` is not a file"));
        }
        fs::metadata(&path)
            .map(|meta| meta.len())
            .map_err(|error| format!("`{rel}` cannot be read: {error}"))
    }

    fn is_file(&self, rel: &str) -> bool {
        self.resolve(rel).is_ok_and(|path| path.is_file())
    }

    fn is_dir(&self, rel: &str) -> bool {
        self.resolve(rel).is_ok_and(|path| path.is_dir())
    }

    fn is_gone(&self, rel: &str) -> bool {
        if lexical_problem(rel).is_some() {
            return false;
        }
        // The root, then each part below it, so no link is followed out of the root to look.
        let rel = normalize(rel);
        let mut at = self.root.clone();
        for part in std::iter::once("").chain(rel.split('/')) {
            if !part.is_empty() {
                at.push(part);
            }
            if let Err(error) = fs::symlink_metadata(&at) {
                return error.kind() == std::io::ErrorKind::NotFound;
            }
            match fs::canonicalize(&at) {
                Ok(inside) if inside.starts_with(&self.root) => at = inside,
                _ => return false,
            }
        }
        false
    }

    fn list(&self, rel: &str, limits: ListLimits) -> Result<Listing, String> {
        let dir = self.resolve(rel)?;
        if !dir.is_dir() {
            return Err(format!("`{rel}` is not a directory"));
        }
        let mut tally = Tally::new(limits);
        self.collect(&dir, &mut tally)?;
        Ok(tally.done())
    }
}

impl DirFiles {
    /// `path` as a refusal shows it: relative to `base`, the listed directory, or to the root when
    /// a link led out of it. A refusal reaches agents, which are not told where the workspace is.
    fn shown(&self, base: &Path, path: &Path) -> String {
        let relative = path
            .strip_prefix(base)
            .or_else(|_| path.strip_prefix(&self.root))
            .unwrap_or_else(|_| Path::new(path.file_name().unwrap_or_default()));
        if relative.as_os_str().is_empty() {
            ".".to_owned()
        } else {
            relative.display().to_string()
        }
    }

    /// Add what `base` holds to `tally`. A loop, not a recursion: the stack it needs is the same
    /// at any depth.
    fn collect(&self, base: &Path, tally: &mut Tally) -> Result<(), String> {
        let unreadable = |path: &Path, error: std::io::Error| {
            format!("`{}` cannot be read: {error}", self.shown(base, path))
        };
        let entries = |dir: &Path| fs::read_dir(dir).map_err(|error| unreadable(dir, error));
        // The directory being read and those it was reached through, `base` first.
        let mut open = vec![(base.to_path_buf(), entries(base)?)];
        while let Some((dir, rest)) = open.last_mut() {
            let Some(entry) = rest.next() else {
                open.pop();
                continue;
            };
            let path = entry.map_err(|error| unreadable(dir, error))?.path();
            let resolved = fs::canonicalize(&path).map_err(|error| unreadable(&path, error))?;
            if !resolved.starts_with(&self.root) {
                return Err(format!(
                    "`{}` leaves the plugin root through a symlink",
                    self.shown(base, &path)
                ));
            }
            let meta = fs::metadata(&resolved).map_err(|error| unreadable(&path, error))?;
            if meta.is_dir() {
                // One already being read, or above one, would be read for ever.
                if open.iter().any(|(dir, _)| dir.starts_with(&resolved)) {
                    return Err(format!(
                        "`{}` links back to a directory that leads to it",
                        self.shown(base, &path)
                    ));
                }
                if open.len() > MAX_FOLDER_DEPTH {
                    return Err(format!(
                        "holds folders more than {MAX_FOLDER_DEPTH} deep, counted through links"
                    ));
                }
                tally.folder()?;
                let inside = entries(&resolved)?;
                open.push((resolved, inside));
                continue;
            }
            if !meta.is_file() {
                return Err(format!("`{}` is not a file", self.shown(base, &path)));
            }
            tally.file(meta.len())?;
            if let Ok(relative) = resolved.strip_prefix(base) {
                let name = relative
                    .components()
                    .map(|part| part.as_os_str().to_str())
                    .collect::<Option<Vec<_>>>()
                    .ok_or_else(|| {
                        format!("`{}` is not a UTF-8 file name", self.shown(base, &path))
                    })?
                    .join("/");
                if let Some(problem) = lexical_problem(&name) {
                    return Err(format!("`{name}` {problem}"));
                }
                tally.found.names.push(name);
            }
        }
        Ok(())
    }
}

/// Caching wrapper around a [`PluginFiles`] reader that reads each relative path at most once
/// and serves identical cached bytes on every subsequent read, eliminating TOCTOU drift between
/// manifest parsing, schema validation/registration, component loading, and deployment config
/// digest computation.
/// Caching wrapper around any [`PluginFiles`] implementation used during `plugins::load` so
/// manifest parsing, schema loading, component `.wasm` loading, and `deployment_config_digest`
/// all read the exact same cached bytes (eliminating TOCTOU). Note: metadata probes (`is_file`,
/// `is_dir`, `list`, and `len` on a cache miss) delegate to the underlying `PluginFiles`, and
/// cached byte slices remain in memory for the lifetime of the `RecordingFiles` handle (including
/// default packs retained by `PackCopy`).
pub(crate) struct RecordingFiles<F> {
    inner: F,
    cached: std::sync::Mutex<std::collections::BTreeMap<String, Vec<u8>>>,
}

impl<F> RecordingFiles<F> {
    pub(crate) fn new(inner: F) -> Self {
        Self {
            inner,
            cached: std::sync::Mutex::new(std::collections::BTreeMap::new()),
        }
    }
}

impl<F: PluginFiles> PluginFiles for RecordingFiles<F> {
    fn read_up_to(&self, rel: &str, most: u64) -> Result<Vec<u8>, String> {
        let key = normalize(rel);
        if let Some(bytes) = self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
        {
            return within(rel, most, Cow::Borrowed(bytes));
        }
        let bytes = self.inner.read_up_to(rel, most)?;
        let mut guard = self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        within(rel, most, Cow::Borrowed(guard.entry(key).or_insert(bytes)))
    }

    fn len(&self, rel: &str) -> Result<u64, String> {
        let key = normalize(rel);
        if let Some(bytes) = self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
        {
            return Ok(bytes.len() as u64);
        }
        self.inner.len(rel)
    }

    fn is_file(&self, rel: &str) -> bool {
        self.inner.is_file(rel)
    }

    fn is_dir(&self, rel: &str) -> bool {
        self.inner.is_dir(rel)
    }

    fn is_gone(&self, rel: &str) -> bool {
        self.inner.is_gone(rel)
    }

    fn list(&self, rel: &str, limits: ListLimits) -> Result<Listing, String> {
        self.inner.list(rel, limits)
    }
}

/// The `plugin.id` of an embedded manifest, read leniently: the catalog is keyed by it even
/// when the rest of the manifest is invalid, which loading an instance reports.
pub(crate) fn embedded_id(text: &str) -> Result<String, super::PluginError> {
    let table: toml::Table = text.parse().map_err(|error: toml::de::Error| {
        super::PluginError::manifest_invalid(
            "compiled plugin manifest",
            "umbel-plugin.toml",
            format!("is not valid TOML: {}", error.message()),
        )
    })?;
    table
        .get("plugin")
        .and_then(|plugin| plugin.get("id"))
        .and_then(toml::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| {
            super::PluginError::manifest_invalid(
                "compiled plugin manifest",
                "plugin.id",
                "is required",
            )
        })
}

/// Parsed manifest, exact manifest bytes, and caching file handle returned by recorded loaders.
pub(crate) type RecordedPluginLoad = (
    super::Manifest,
    Vec<u8>,
    std::sync::Arc<dyn PluginFiles + Send + Sync>,
);

/// Parse, validate, and wrap a compiled plugin's manifest and static assets in [`RecordingFiles`].
pub(crate) fn load_compiled_recorded(
    id: &str,
    manifest_text: &str,
    assets: &'static [Asset],
) -> Result<RecordedPluginLoad, (super::PluginError, bool)> {
    let manifest_bytes = manifest_text.as_bytes().to_vec();
    let manifest = super::Manifest::parse(manifest_text, &format!("compiled:{id}"))
        .map_err(|error| (error, false))?;
    let files = std::sync::Arc::new(RecordingFiles::new(AssetFiles::new(assets)));
    manifest
        .validate_files(files.as_ref())
        .map_err(|error| (error, manifest.is_http_mount()))?;
    Ok((manifest, manifest_bytes, files))
}

/// Wrapper around [`compute_plugin_artifact_entry`] mapping errors to [`super::PluginError`].
pub(crate) fn compute_loaded_plugin_digest(
    instance_id: &str,
    compiled_id: Option<&str>,
    manifest_bytes: &[u8],
    manifest: &super::Manifest,
    files: &dyn PluginFiles,
) -> Result<serde_json::Value, super::PluginError> {
    compute_plugin_artifact_entry(instance_id, compiled_id, manifest_bytes, manifest, files)
        .map_err(|problem| super::PluginError::load_failed(instance_id, problem))
}

/// Canonical digest entry for a loaded mounted plugin, extending [`compute_loaded_plugin_digest`]
/// with the exact live mounted tool surface (including validation, advertised input, and output
/// schemas) discovered from the mounted MCP server.
#[cfg(feature = "mounted")]
pub(crate) fn compute_mounted_plugin_digest(
    instance_id: &str,
    manifest_bytes: &[u8],
    manifest: &super::Manifest,
    files: &dyn PluginFiles,
    mount: &super::loader::MountReport,
    commands: &[(afd::CommandDefinition, serde_json::Value)],
    advertised: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<serde_json::Value, super::PluginError> {
    let mut entry =
        compute_loaded_plugin_digest(instance_id, None, manifest_bytes, manifest, files)?;
    let by_name: std::collections::BTreeMap<&str, (&afd::CommandDefinition, &serde_json::Value)> =
        commands
            .iter()
            .map(|(def, schema)| (def.name.as_str(), (def, schema)))
            .collect();
    let mut tools: Vec<serde_json::Value> = mount
        .tools
        .iter()
        .map(|t| {
            let mut effects: Vec<String> = t.effects.iter().map(|e| format!("{e:?}")).collect();
            effects.sort();
            let input_schema = by_name
                .get(t.command.as_str())
                .map_or(serde_json::Value::Null, |(_, schema)| (*schema).clone());
            // Hash the ORIGINAL upstream `outputSchema` JSON (not the narrowed `afd::JsonSchema`),
            // so distinct JSON Schema constructs such as `oneOf` never collapse to `null`.
            let output_schema = t
                .raw_output_schema
                .clone()
                .unwrap_or(serde_json::Value::Null);
            let advertised_schema = advertised
                .get(&t.command)
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            serde_json::json!({
                "command": t.command,
                "tool": t.tool,
                "effects": effects,
                "mutation": t.mutation,
                "bindSpace": t.bind_space,
                "firstClass": t.first_class,
                "inputSchema": input_schema,
                "advertisedInputSchema": advertised_schema,
                "outputSchema": output_schema,
            })
        })
        .collect();
    tools.sort_by(|a, b| a["command"].as_str().cmp(&b["command"].as_str()));
    if let Some(obj) = entry.as_object_mut() {
        obj.insert("mountPrefix".to_owned(), serde_json::json!(mount.prefix));
        obj.insert(
            "mountTransport".to_owned(),
            serde_json::json!(format!("{:?}", mount.transport)),
        );
        obj.insert(
            "mountedCommands".to_owned(),
            serde_json::Value::Array(tools),
        );
    }
    Ok(entry)
}

/// Canonical digest entry for an optional plugin instance that failed to load during `plugins::load`
/// so a peer where the optional plugin failed can never match a peer where it loaded.
pub(crate) fn failed_plugin_digest(instance_id: &str) -> serde_json::Value {
    serde_json::json!({
        "id": instance_id,
        "status": "failed",
    })
}

/// Read, validate, and cache a directory plugin's manifest through a single [`RecordingFiles`]
/// handle so manifest parsing, schema validation, component loading, and digest computation all
/// observe the exact same bytes (zero TOCTOU).
pub(crate) fn load_directory_recorded(
    instance_id: &str,
    dir: &Path,
) -> Result<RecordedPluginLoad, (super::PluginError, bool)> {
    let file = dir.join(super::MANIFEST_FILE).display().to_string();
    let dir_files = DirFiles::new(dir)
        .map_err(|error| (super::PluginError::not_found(instance_id, error), false))?;
    let files = std::sync::Arc::new(RecordingFiles::new(dir_files));
    let size = files.len(super::MANIFEST_FILE).map_err(|problem| {
        (
            super::PluginError::manifest_invalid(&file, super::MANIFEST_FILE, problem),
            false,
        )
    })?;
    if size > super::manifest::MAX_MANIFEST_BYTES {
        return Err((
            super::PluginError::manifest_invalid(
                &file,
                super::MANIFEST_FILE,
                format!(
                    "is {size} bytes; the limit is {}",
                    super::manifest::MAX_MANIFEST_BYTES
                ),
            ),
            false,
        ));
    }
    let manifest_bytes = files.read(super::MANIFEST_FILE).map_err(|problem| {
        (
            super::PluginError::manifest_invalid(&file, super::MANIFEST_FILE, problem),
            false,
        )
    })?;
    let text = String::from_utf8(manifest_bytes.clone()).map_err(|_| {
        (
            super::PluginError::manifest_invalid(&file, super::MANIFEST_FILE, "is not valid UTF-8"),
            false,
        )
    })?;
    let manifest = super::Manifest::parse(&text, &file).map_err(|error| (error, false))?;
    manifest
        .validate_files(files.as_ref())
        .map_err(|error| (error, manifest.is_http_mount()))?;
    Ok((manifest, manifest_bytes, files))
}

/// File-backed schemas needed by both the artifact digest and the trial host.
pub(crate) fn schema_paths(manifest: &super::Manifest) -> impl Iterator<Item = &String> {
    manifest
        .commands
        .iter()
        .flat_map(|command| std::iter::once(&command.input_schema).chain(&command.returns))
        .chain(
            manifest
                .pipelines
                .iter()
                .map(|pipeline| &pipeline.input_schema),
        )
        .chain(manifest.config.iter().map(|config| &config.schema))
        .filter_map(|schema| match schema {
            super::SchemaRef::File(path) => Some(path),
            super::SchemaRef::Inline(_) => None,
        })
}

/// Compute the canonical plugin artifact digest entry from the EXACT manifest, schema, and
/// component bytes cached inside `files` (`RecordingFiles`), shared by both `plugins::load` and
/// `backends::config_digest`.
pub(crate) fn compute_plugin_artifact_entry(
    instance_id: &str,
    compiled_id: Option<&str>,
    manifest_bytes: &[u8],
    manifest: &super::Manifest,
    files: &dyn PluginFiles,
) -> Result<serde_json::Value, String> {
    use sha2::{Digest as _, Sha256};
    let hash_hex = |bytes: &[u8]| -> String {
        let digest = Sha256::digest(bytes);
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        format!("sha256:{hex}")
    };
    let manifest_digest = hash_hex(manifest_bytes);
    let artifact_digest = match &manifest.component {
        Some(comp) => {
            let wasm_bytes = files.read(&comp.path)?;
            Some(hash_hex(&wasm_bytes))
        }
        None => None,
    };
    let mut schema_digests = std::collections::BTreeMap::<String, String>::new();
    for rel in schema_paths(manifest) {
        if !schema_digests.contains_key(rel) {
            let bytes = files.read(rel)?;
            schema_digests.insert(rel.clone(), hash_hex(&bytes));
        }
    }
    if let Some(cid) = compiled_id {
        Ok(serde_json::json!({
            "id": instance_id,
            "status": "loaded",
            "kind": "compiled",
            "compiledId": cid,
            "manifestDigest": manifest_digest,
            "schemaDigests": schema_digests,
        }))
    } else {
        Ok(serde_json::json!({
            "id": instance_id,
            "status": "loaded",
            "kind": format!("{:?}", manifest.plugin.kind),
            "manifestDigest": manifest_digest,
            "artifactDigest": artifact_digest,
            "schemaDigests": schema_digests,
        }))
    }
}

/// The files a compiled plugin embeds (`Plugin::assets`, `CompiledPlugin::assets`), by relative
/// path.
#[derive(Debug, Clone, Copy)]
pub struct AssetFiles {
    assets: &'static [Asset],
}

impl AssetFiles {
    /// The files of `assets`.
    pub fn new(assets: &'static [Asset]) -> Self {
        Self { assets }
    }

    /// The asset at `rel`, after the lexical rules and with a leading `./` ignored.
    fn find(&self, rel: &str) -> Result<&'static Asset, String> {
        if let Some(problem) = lexical_problem(rel) {
            return Err(format!("`{rel}` {problem}"));
        }
        let wanted = normalize(rel);
        self.assets
            .iter()
            .find(|asset| asset.path == wanted)
            .ok_or_else(|| format!("`{rel}` is not among the plugin's embedded files"))
    }
}

/// `rel` without `.` segments and a trailing `/`.
fn normalize(rel: &str) -> String {
    rel.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
}

impl PluginFiles for AssetFiles {
    fn read_up_to(&self, rel: &str, most: u64) -> Result<Vec<u8>, String> {
        let asset = self.find(rel)?;
        within(rel, most, Cow::Borrowed(asset.bytes))
    }

    fn len(&self, rel: &str) -> Result<u64, String> {
        self.find(rel).map(|asset| asset.bytes.len() as u64)
    }

    fn is_file(&self, rel: &str) -> bool {
        self.find(rel).is_ok()
    }

    fn is_dir(&self, rel: &str) -> bool {
        if lexical_problem(rel).is_some() {
            return false;
        }
        let prefix = format!("{}/", normalize(rel));
        self.assets
            .iter()
            .any(|asset| asset.path.starts_with(&prefix))
    }

    fn list(&self, rel: &str, limits: ListLimits) -> Result<Listing, String> {
        if let Some(problem) = lexical_problem(rel) {
            return Err(format!("`{rel}` {problem}"));
        }
        let prefix = format!("{}/", normalize(rel));
        let mut tally = Tally::new(limits);
        for asset in self.assets {
            if let Some(name) = asset.path.strip_prefix(&prefix) {
                // Sized as a read finds it, so a path no read could find is refused.
                tally.file(self.len(asset.path)?)?;
                tally.found.names.push(name.to_owned());
            }
        }
        if tally.files == 0 {
            return Err(format!(
                "`{rel}` is not a directory among the embedded files"
            ));
        }
        Ok(tally.done())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANY: ListLimits = ListLimits {
        entries: 10,
        bytes: 10,
    };

    static ASSETS: &[Asset] = &[
        Asset {
            path: "packs/greetings/pack.toml",
            bytes: b"x",
        },
        Asset {
            path: "packs/greetings/data/salutation.txt",
            bytes: b"Hello",
        },
        Asset {
            path: "schemas/a.json",
            bytes: b"{}",
        },
    ];

    #[test]
    fn embedded_files_follow_the_directory_rules() {
        let files = AssetFiles::new(ASSETS);
        assert_eq!(files.read("./schemas/a.json").unwrap(), b"{}");
        assert_eq!(files.len("packs/greetings/data/salutation.txt").unwrap(), 5);
        assert!(files.is_file("schemas/a.json"));
        assert!(!files.is_file("schemas"));
        assert!(files.is_dir("packs/greetings"));
        assert!(files.is_dir("packs/greetings/"));
        assert!(!files.is_dir("packs/other"));
        assert!(files.read("../x").is_err());
        assert_eq!(
            files.list("packs/greetings", ANY).unwrap().names,
            ["data/salutation.txt", "pack.toml"]
        );
        assert!(files.list("nope", ANY).is_err());
        // Two files of six bytes in all: at each limit, then one past it.
        let list = |entries, bytes| files.list("packs/greetings", ListLimits { entries, bytes });
        assert_eq!(list(2, 6).unwrap().bytes, 6);
        assert!(list(1, 6).is_err());
        assert!(list(2, 5).is_err());
    }

    /// A reader whose files have grown since they were listed; it keeps the `most` of each read.
    struct Grown(std::cell::RefCell<Vec<u64>>);

    impl PluginFiles for Grown {
        fn read_up_to(&self, _: &str, most: u64) -> Result<Vec<u8>, String> {
            self.0.borrow_mut().push(most);
            Ok(vec![0xff; 3])
        }

        fn len(&self, _: &str) -> Result<u64, String> {
            Ok(1)
        }

        fn is_file(&self, _: &str) -> bool {
            true
        }

        fn is_dir(&self, _: &str) -> bool {
            true
        }

        fn list(&self, _: &str, _: ListLimits) -> Result<Listing, String> {
            Ok(Listing {
                names: vec!["SKILL.md".to_owned(), "a.md".to_owned()],
                bytes: 2,
            })
        }
    }

    #[test]
    fn a_file_that_grew_after_it_was_listed_is_read_within_the_limit() {
        let files = Grown(Default::default());
        let _ = super::super::skills::read_skill(&files, "s", ".");
        let most = super::super::skills::MAX_SKILL_BYTES;
        assert_eq!(files.0.take(), [most, most - 3]);
        let _ = super::super::packs::check_pack_files(&files, ".", "p", "p", "p");
        assert_eq!(files.0.take(), [super::super::packs::MAX_PACK_BYTES]);
    }

    #[test]
    fn a_read_takes_in_no_more_than_it_was_allowed() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a"), "four").unwrap();
        let files = RecordingFiles::new(DirFiles::new(dir.path()).unwrap());
        assert!(files.read_up_to("a", 3).is_err());
        assert_eq!(files.read_up_to("a", 4).unwrap(), b"four");
        // From the cache, too.
        assert!(files.read_up_to("a", 3).is_err());
        assert!(
            AssetFiles::new(ASSETS)
                .read_up_to("schemas/a.json", 1)
                .is_err()
        );
    }

    #[test]
    fn only_what_is_missing_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("packs/p")).unwrap();
        fs::write(dir.path().join("packs/file"), "").unwrap();
        let files = RecordingFiles::new(DirFiles::new(dir.path()).unwrap());
        for there in [".", "packs/p", "packs/p/", "./packs/file", "../absent"] {
            assert!(!files.is_gone(there), "{there}");
        }
        fs::remove_dir_all(dir.path().join("packs/p")).unwrap();
        for gone in ["packs/p", "packs/p/", "packs/p/.", "absent/p"] {
            assert!(files.is_gone(gone), "{gone}");
        }
        fs::remove_dir_all(dir.path()).unwrap();
        for gone in [".", "packs/p"] {
            assert!(files.is_gone(gone), "{gone}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_broken_link_is_not_gone() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = |to: &Path, at: &str| {
            std::os::unix::fs::symlink(to, dir.path().join(at)).unwrap();
        };
        link(Path::new("nowhere"), "broken");
        link(outside.path(), "out");
        let files = DirFiles::new(dir.path()).unwrap();
        for there in ["broken", "broken/", "broken/.", "broken/p", "out", "out/p"] {
            assert!(!files.is_gone(there), "{there}");
        }
    }

    #[test]
    fn lexical_rules() {
        for ok in ["a", "a/b.json", "./a", "schemas/x.input.json"] {
            assert_eq!(lexical_problem(ok), None, "{ok}");
        }
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a\\b", "C:/x"] {
            // `C:/x` is a plain relative name on Unix; it is refused on Windows.
            if bad == "C:/x" && !cfg!(windows) {
                continue;
            }
            assert!(lexical_problem(bad).is_some(), "{bad}");
        }
    }

    #[test]
    fn file_schemas_for_boot_and_digest_include_each_manifest_location() {
        let manifest = super::super::Manifest::parse(
            r#"manifest_version = 9
protocol = 1
[plugin]
id = "demo"
title = "Demo"
version = "1.0.0"
description = "Schema paths"
kind = "compiled"
domains = ["demo"]
[[commands]]
name = "demo-read"
description = "Read"
effects = ["inspect"]
input_schema = "input.json"
returns = "result.json"
[[commands]]
name = "demo-list"
description = "List"
effects = ["inspect"]
input_schema = { type = "object" }
[[pipelines]]
name = "demo-run"
description = "Run"
effects = ["inspect"]
input_schema = "pipeline.json"
[[pipelines.steps]]
command = "demo-read"
[config]
schema = "config.json"
"#,
            "demo",
        )
        .unwrap();
        assert_eq!(
            schema_paths(&manifest).collect::<Vec<_>>(),
            ["input.json", "result.json", "pipeline.json", "config.json"]
        );
    }

    #[cfg(feature = "mounted")]
    #[test]
    fn mounted_plugin_digest_distinguishes_raw_oneof_output_schemas() {
        let manifest_text = r#"manifest_version = 9
protocol = 1

[plugin]
id = "ext"
title = "Ext"
version = "0.1.0"
description = "mounted"
kind = "mounted"
domains = ["ext"]

[mount]
prefix = "ext"
transport = "stdio"
command = ["echo"]
"#;
        let manifest = super::super::Manifest::parse(manifest_text, "ext").unwrap();
        let files = AssetFiles::new(&[]);
        let mk_report = |out_schema: serde_json::Value| super::super::loader::MountReport {
            prefix: "ext".to_owned(),
            transport: super::super::manifest::Transport::Stdio,
            bearer_configured: false,
            tools: vec![super::super::loader::MountToolReport {
                tool: "run".to_owned(),
                command: "ext-run".to_owned(),
                description: "run".to_owned(),
                effects: vec![super::super::manifest::Effect::External],
                mutation: true,
                bind_space: false,
                first_class: false,
                raw_output_schema: Some(out_schema),
            }],
            skipped: Vec::new(),
            warnings: Vec::new(),
        };
        let d_a = compute_mounted_plugin_digest(
            "ext",
            manifest_text.as_bytes(),
            &manifest,
            &files,
            &mk_report(serde_json::json!({ "oneOf": [{ "type": "string" }] })),
            &[],
            &std::collections::BTreeMap::new(),
        )
        .unwrap();
        let d_b = compute_mounted_plugin_digest(
            "ext",
            manifest_text.as_bytes(),
            &manifest,
            &files,
            &mk_report(serde_json::json!({ "oneOf": [{ "type": "integer" }] })),
            &[],
            &std::collections::BTreeMap::new(),
        )
        .unwrap();
        assert_ne!(
            d_a, d_b,
            "distinct raw oneOf outputSchema contracts MUST produce different mounted digests"
        );
    }
}
