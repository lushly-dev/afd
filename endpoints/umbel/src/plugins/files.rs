//! The files of one plugin, confined to its root.
//!
//! A manifest names schemas, a component, packs and skills by relative path. [`PluginFiles`] is
//! how the loader reads them: [`DirFiles`] over a directory, and [`AssetFiles`] over the assets a
//! compiled plugin embeds. Every path stays inside the root: no `..`, no absolute path,
//! and symlinks are resolved and checked.

use std::fs;
use std::path::{Component, Path, PathBuf};

use umbel_sdk::Asset;

/// Read access to the files of one plugin by relative path.
pub trait PluginFiles {
    /// The bytes of the file at `rel`.
    ///
    /// # Errors
    /// A sentence saying why the path cannot be read: it escapes the root, is missing, or is not
    /// a file.
    fn read(&self, rel: &str) -> Result<Vec<u8>, String>;
    /// The size in bytes of the file at `rel`.
    ///
    /// # Errors
    /// The same sentences as [`read`](Self::read).
    fn len(&self, rel: &str) -> Result<u64, String>;
    /// Whether `rel` is a file inside the root.
    fn is_file(&self, rel: &str) -> bool;
    /// Whether `rel` is a directory inside the root.
    fn is_dir(&self, rel: &str) -> bool;
    /// Every file under the directory `rel`, as paths relative to `rel` with `/` separators, in
    /// byte order.
    ///
    /// # Errors
    /// A sentence saying why `rel` is not a directory inside the root, or which symlink under it
    /// leaves the root or links back to a directory that leads to it.
    fn list(&self, rel: &str) -> Result<Vec<String>, String>;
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

    /// The number of files and their total bytes under the directory `rel`.
    ///
    /// # Errors
    /// A sentence when `rel` is not a directory in the root, or a symlink inside it leaves it or
    /// links back to a directory that leads to it.
    pub fn tree(&self, rel: &str) -> Result<(usize, u64), String> {
        let dir = self.resolve(rel)?;
        if !dir.is_dir() {
            return Err(format!("`{rel}` is not a directory"));
        }
        let mut totals = (0usize, 0u64);
        self.walk(&mut vec![dir], &mut totals)?;
        Ok(totals)
    }

    /// Add `next`, which `entry` resolved to, to `open`, the directories being read from the
    /// first down. One already there, or above one, would be read for ever.
    fn enter(&self, open: &mut Vec<PathBuf>, entry: &Path, next: PathBuf) -> Result<(), String> {
        if open.iter().any(|dir| dir.starts_with(&next)) {
            // Relative to the root: an override's refusal reaches agents, which are not told where
            // the workspace is.
            let link = entry.strip_prefix(&self.root).unwrap_or(entry);
            return Err(format!(
                "`{}` links back to a directory that leads to it",
                link.display()
            ));
        }
        open.push(next);
        Ok(())
    }

    /// Total the last directory of `open`, which holds it and those it was reached through.
    fn walk(&self, open: &mut Vec<PathBuf>, totals: &mut (usize, u64)) -> Result<(), String> {
        let Some(dir) = open.last() else {
            return Ok(());
        };
        let entries = fs::read_dir(dir).map_err(|error| format!("{}: {error}", dir.display()))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let resolved =
                fs::canonicalize(&path).map_err(|error| format!("{}: {error}", path.display()))?;
            if !resolved.starts_with(&self.root) {
                return Err(format!(
                    "{} leaves the plugin root through a symlink",
                    path.display()
                ));
            }
            if entry.file_name().to_str().is_none() {
                return Err(format!("{} is not a UTF-8 file name", path.display()));
            }
            if resolved.is_dir() {
                self.enter(open, &path, resolved)?;
                self.walk(open, totals)?;
                open.pop();
            } else {
                totals.0 += 1;
                totals.1 += fs::metadata(&resolved).map_or(0, |meta| meta.len());
            }
        }
        Ok(())
    }
}

impl PluginFiles for DirFiles {
    fn read(&self, rel: &str) -> Result<Vec<u8>, String> {
        let path = self.resolve(rel)?;
        if !path.is_file() {
            return Err(format!("`{rel}` is not a file"));
        }
        fs::read(&path).map_err(|error| format!("`{rel}` cannot be read: {error}"))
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

    fn list(&self, rel: &str) -> Result<Vec<String>, String> {
        let dir = self.resolve(rel)?;
        if !dir.is_dir() {
            return Err(format!("`{rel}` is not a directory"));
        }
        let mut names = Vec::new();
        self.collect(&dir, &mut vec![dir.clone()], &mut names)?;
        names.sort();
        Ok(names)
    }
}

impl DirFiles {
    /// List the last directory of `open`, which holds it and those it was reached through.
    fn collect(
        &self,
        base: &Path,
        open: &mut Vec<PathBuf>,
        names: &mut Vec<String>,
    ) -> Result<(), String> {
        let Some(dir) = open.last() else {
            return Ok(());
        };
        let entries = fs::read_dir(dir).map_err(|error| format!("{}: {error}", dir.display()))?;
        for entry in entries.flatten() {
            let resolved = fs::canonicalize(entry.path())
                .map_err(|error| format!("{}: {error}", entry.path().display()))?;
            if !resolved.starts_with(&self.root) {
                return Err(format!(
                    "{} leaves the plugin root through a symlink",
                    entry.path().display()
                ));
            }
            if resolved.is_dir() {
                self.enter(open, &entry.path(), resolved)?;
                self.collect(base, open, names)?;
                open.pop();
            } else if let Ok(relative) = resolved.strip_prefix(base) {
                let text = relative
                    .components()
                    .map(|part| part.as_os_str().to_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
                    .ok_or_else(|| format!("{} is not a UTF-8 file name", resolved.display()))?;
                names.push(text.join("/"));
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
    fn read(&self, rel: &str) -> Result<Vec<u8>, String> {
        let key = normalize(rel);
        if let Some(bytes) = self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
        {
            return Ok(bytes.clone());
        }
        let bytes = self.inner.read(rel)?;
        let mut guard = self
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(guard.entry(key).or_insert(bytes).clone())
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

    fn list(&self, rel: &str) -> Result<Vec<String>, String> {
        self.inner.list(rel)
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
    let mut record_schema = |schema_ref: &super::SchemaRef| -> Result<(), String> {
        if let super::SchemaRef::File(rel) = schema_ref
            && !schema_digests.contains_key(rel)
        {
            let bytes = files.read(rel)?;
            schema_digests.insert(rel.clone(), hash_hex(&bytes));
        }
        Ok(())
    };
    for cmd in &manifest.commands {
        record_schema(&cmd.input_schema)?;
        if let Some(returns) = &cmd.returns {
            record_schema(returns)?;
        }
    }
    for pipeline in &manifest.pipelines {
        record_schema(&pipeline.input_schema)?;
    }
    if let Some(cfg) = &manifest.config {
        record_schema(&cfg.schema)?;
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
    fn read(&self, rel: &str) -> Result<Vec<u8>, String> {
        self.find(rel).map(|asset| asset.bytes.to_vec())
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

    fn list(&self, rel: &str) -> Result<Vec<String>, String> {
        if let Some(problem) = lexical_problem(rel) {
            return Err(format!("`{rel}` {problem}"));
        }
        let prefix = format!("{}/", normalize(rel));
        let mut names: Vec<String> = self
            .assets
            .iter()
            .filter_map(|asset| asset.path.strip_prefix(&prefix).map(str::to_owned))
            .collect();
        if names.is_empty() {
            return Err(format!(
                "`{rel}` is not a directory among the embedded files"
            ));
        }
        names.sort();
        Ok(names)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
            files.list("packs/greetings").unwrap(),
            ["data/salutation.txt", "pack.toml"]
        );
        assert!(files.list("nope").is_err());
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
