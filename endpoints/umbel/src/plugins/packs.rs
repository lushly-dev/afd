//! `pack.toml`, pack manifest version 1, and the rules a pack directory keeps
//! (specification section 8.2, D46).
//!
//! A pack is a directory with a `pack.toml` and up to three subdirectories: `data/`,
//! `reference/` and `rules/`. A space may hold an override of the same id under
//! `spaces/<space>/packs/<plugin id>/<pack id>/`, which replaces the default whole.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use toml::{Table, Value};

use super::error::PluginError;
use super::files::{DirFiles, ListLimits, PluginFiles};
use super::manifest::PackDecl;
use super::{PACK_VERSION, is_kebab_id, is_plugin_id, is_semver};
use crate::workspace::SpaceId;

const KEYS: &[&str] = &[
    "pack_version",
    "id",
    "plugin",
    "version",
    "title",
    "description",
];
const SUBDIRECTORIES: &[&str] = &["data", "reference", "rules"];
/// At most this many files in one pack.
pub const MAX_PACK_FILES: usize = 1000;
/// At most this many bytes in one pack.
pub const MAX_PACK_BYTES: u64 = 64 * 1024 * 1024;
const LIMITS: ListLimits = ListLimits {
    entries: MAX_PACK_FILES,
    bytes: MAX_PACK_BYTES,
};

/// A validated `pack.toml`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct PackManifest {
    /// The pack id; equals the plugin manifest's `[[packs]]` id.
    pub id: String,
    /// The plugin id.
    pub plugin: String,
    /// The pack's semantic version; an override's is the deployer's.
    pub version: String,
    /// The display title.
    pub title: String,
    /// What the pack holds.
    pub description: String,
}

/// What a valid pack holds.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct PackReport {
    /// The pack's `pack.toml`.
    pub manifest: PackManifest,
    /// How many files it holds, `pack.toml` included.
    pub files: usize,
    /// The size held to the limit: theirs, and that of files a link reaches in the plugin outside
    /// the pack, which are not listed.
    pub bytes: u64,
}

impl PackManifest {
    /// Validate the text of a `pack.toml`; `label` names the file in messages.
    ///
    /// # Errors
    /// `PACK_INVALID` naming the key.
    pub fn parse(text: &str, label: &str) -> Result<Self, PluginError> {
        let bad = |key: &str, problem: &str| {
            PluginError::pack_invalid(label, format!("has `{key}` that {problem}"))
        };
        let table: Table = text.parse().map_err(|error: toml::de::Error| {
            PluginError::pack_invalid(
                label,
                format!("has pack.toml that is not valid TOML: {}", error.message()),
            )
        })?;
        for key in table.keys() {
            if !KEYS.contains(&key.as_str()) {
                return Err(bad(key, "is not a known key"));
            }
        }
        match table.get("pack_version") {
            Some(Value::Integer(value)) if *value == i64::from(PACK_VERSION) => {}
            _ => return Err(bad("pack_version", "must be the integer 1")),
        }
        let string = |key: &str| match table.get(key) {
            Some(Value::String(value)) => Ok(value.clone()),
            _ => Err(bad(key, "is required and must be a string")),
        };
        let id = string("id")?;
        if !is_kebab_id(&id, 63) {
            return Err(bad("id", "must match ^[a-z][a-z0-9-]{0,62}$"));
        }
        let plugin = string("plugin")?;
        if !is_plugin_id(&plugin) {
            return Err(bad("plugin", "must be a plugin id"));
        }
        let version = string("version")?;
        if !is_semver(&version) {
            return Err(bad("version", "must be a semantic version such as 1.0.0"));
        }
        let title = string("title")?;
        let description = string("description")?;
        if !(1..=80).contains(&title.chars().count()) {
            return Err(bad("title", "must be 1 to 80 characters"));
        }
        if !(1..=500).contains(&description.chars().count()) {
            return Err(bad("description", "must be 1 to 500 characters"));
        }
        Ok(Self {
            id,
            plugin,
            version,
            title,
            description,
        })
    }
}

/// Check the pack directory `dir`: its `pack.toml` is valid and names `id` and `plugin`, it
/// holds only `pack.toml` and the three subdirectories, no symlink leaves it or links back to a
/// directory that leads to it, and it is within the limits. Loading checks a plugin's own pack from
/// the plugin's root instead, where a link may lead elsewhere in the plugin.
///
/// # Errors
/// `PACK_INVALID` naming the pack's path.
pub fn check_pack(dir: &Path, id: &str, plugin: &str) -> Result<PackReport, PluginError> {
    let label = dir.display().to_string();
    let files = DirFiles::new(dir)
        .map_err(|error| PluginError::pack_invalid(&label, format!("cannot be read: {error}")))?;
    check_pack_files(&files, ".", &label, id, plugin)
}

/// The rules of [`check_pack`] over the pack at `root` (`.` for the whole of `files`) in any
/// [`PluginFiles`], so a compiled plugin's embedded pack is checked as a directory is,
/// but for the folder limits, which only a directory has. Loading, `plugin-check` and the doctor
/// all check a plugin's own pack here, with `files` the plugin's, so they accept the same links.
pub(crate) fn check_pack_files(
    files: &dyn PluginFiles,
    root: &str,
    label: &str,
    id: &str,
    plugin: &str,
) -> Result<PackReport, PluginError> {
    // First, so nothing is read from a pack past its limits.
    let listing = files
        .list(root, LIMITS)
        .map_err(|problem| PluginError::pack_invalid(label, problem))?;
    let bytes = files
        .read_up_to(&join(root, "pack.toml"), MAX_PACK_BYTES)
        .map_err(|problem| {
            PluginError::pack_invalid(label, format!("has no readable pack.toml ({problem})"))
        })?;
    let text = String::from_utf8(bytes)
        .map_err(|_| PluginError::pack_invalid(label, "has a pack.toml that is not UTF-8"))?;
    let manifest = PackManifest::parse(&text, label)?;
    if manifest.id != id || manifest.plugin != plugin {
        return Err(PluginError::pack_invalid(
            label,
            format!(
                "declares id `{}` of plugin `{}`, not `{id}` of `{plugin}`",
                manifest.id, manifest.plugin
            ),
        ));
    }
    for name in &listing.names {
        let top = name.split('/').next().unwrap_or(name);
        let allowed =
            (name == "pack.toml") || (name.contains('/') && SUBDIRECTORIES.contains(&top));
        if !allowed {
            return Err(PluginError::pack_invalid(
                label,
                format!(
                    "holds `{top}`; a pack holds pack.toml and the directories data, reference and rules"
                ),
            ));
        }
    }
    Ok(PackReport {
        manifest,
        files: listing.names.len(),
        bytes: listing.bytes,
    })
}

/// What a copy of the pack at `root` of `files` needs to load, as paths of `files`: the files it
/// lists, and its `pack.toml`, which is not listed when it links out of the pack. Nor is anything
/// else a link reaches outside the pack, which the check of a pack only counts.
pub(crate) fn pack_paths(files: &dyn PluginFiles, root: &str) -> Result<Vec<String>, String> {
    let mut names = files.list(root, LIMITS)?.names;
    if !names.iter().any(|name| name == "pack.toml") && files.is_file(&join(root, "pack.toml")) {
        names.push("pack.toml".to_owned());
    }
    Ok(names.iter().map(|name| join(root, name)).collect())
}

fn join(root: &str, name: &str) -> String {
    if root == "." {
        name.to_owned()
    } else {
        format!("{}/{name}", root.trim_end_matches('/'))
    }
}

/// Where one effective copy of a pack comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PackOrigin {
    /// The plugin's own pack.
    Default,
    /// The pack directory of the space (D46).
    Override,
}

impl PackOrigin {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Override => "override",
        }
    }
}

/// The files of one effective pack: the plugin's default, or a space's override that replaced it
/// whole. A default is validated at `seal`; an override at `seal` and again each time a call
/// first reads it (D222). Bytes are read when a plugin asks for them.
pub(crate) struct PackCopy {
    pub(crate) origin: PackOrigin,
    pub(crate) version: String,
    pub(crate) files: usize,
    files_source: Arc<dyn PluginFiles + Send + Sync>,
    root: String,
    /// Names the pack in a refusal.
    label: String,
}

impl PackCopy {
    /// The pack's files as the disk holds them now.
    ///
    /// # Errors
    /// `PACK_INVALID` when the pack no longer lists within section 8.2's rules.
    pub(crate) fn list(&self) -> Result<Vec<String>, PluginError> {
        self.files_source
            .list(&self.root, LIMITS)
            .map(|listing| listing.names)
            .map_err(|problem| PluginError::pack_invalid(&self.label, problem))
    }

    /// Whether the pack's directory was removed.
    pub(crate) fn is_gone(&self) -> bool {
        self.files_source.is_gone(&self.root)
    }

    pub(crate) fn len(&self, path: &str) -> Result<u64, String> {
        self.files_source.len(&join(&self.root, path))
    }

    pub(crate) fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        self.files_source.read(&join(&self.root, path))
    }
}

/// How one pack is served, as `plugin-show` reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PackState {
    pub(crate) space: String,
    pub(crate) origin: PackOrigin,
    pub(crate) version: String,
    pub(crate) files: usize,
    /// For an override that breaks a rule of section 8.2, the host's `PACK_INVALID` message and
    /// suggestion; `version` is then empty and `files` 0. Calls that read it are refused (D222).
    pub(crate) problem: Option<(String, String)>,
}

/// One instance's packs. The defaults are read at `seal`; each space's override is checked at
/// `seal` (D46) and found and checked again on each call that reads it (D222), so a new, changed
/// or removed override is served without a restart.
pub(crate) struct PackSet {
    entries: BTreeMap<String, Arc<PackCopy>>,
    spaces: Vec<SpaceId>,
    spaces_dir: PathBuf,
    plugin: String,
}

impl PackSet {
    /// Validate the plugin's default packs and, for each of `spaces`, the override under
    /// `<spaces dir>/<space>/packs/<plugin>/<pack>/`. An override replaces the default whole in
    /// its space; files are never merged.
    ///
    /// # Errors
    /// `PACK_INVALID` for a default or an override that breaks a rule of section 8.2.
    pub(crate) fn load(
        spaces_dir: &Path,
        plugin: &str,
        decls: &[PackDecl],
        files: &Arc<dyn PluginFiles + Send + Sync>,
        spaces: &[SpaceId],
    ) -> Result<Self, PluginError> {
        let mut entries = BTreeMap::new();
        for decl in decls {
            let label = format!("pack `{}` of plugin `{plugin}` ({})", decl.id, decl.path);
            let report = check_pack_files(files.as_ref(), &decl.path, &label, &decl.id, plugin)?;
            let default = PackCopy {
                origin: PackOrigin::Default,
                version: report.manifest.version,
                files: report.files,
                files_source: Arc::clone(files),
                root: decl.path.clone(),
                label,
            };
            entries.insert(decl.id.clone(), Arc::new(default));
        }
        let set = Self {
            entries,
            spaces: spaces.to_vec(),
            spaces_dir: spaces_dir.to_path_buf(),
            plugin: plugin.to_owned(),
        };
        // An invalid override still fails the instance's load (D46).
        for id in set.entries.keys() {
            for space in spaces {
                set.effective(id, space).transpose()?;
            }
        }
        Ok(set)
    }

    /// The ids of the packs, in name order.
    pub(crate) fn ids(&self) -> impl Iterator<Item = &str> {
        self.entries.keys().map(String::as_str)
    }

    /// The spaces the instance is enabled for, the only ones with overrides.
    pub(crate) fn spaces(&self) -> &[SpaceId] {
        &self.spaces
    }

    /// The effective copy of `pack` in `space` as the disk holds it now: the space's override,
    /// found and checked against section 8.2's rules on this call, else the plugin's default
    /// (D222). `None` when the plugin declares no such pack.
    ///
    /// # Errors
    /// `PACK_INVALID` for an override that breaks a rule of section 8.2.
    pub(crate) fn effective(
        &self,
        pack: &str,
        space: &SpaceId,
    ) -> Option<Result<Arc<PackCopy>, PluginError>> {
        let default = self.entries.get(pack)?;
        // Only the instance's own spaces have overrides, whatever gate let the call through.
        if !self.spaces.contains(space) {
            return Some(Ok(Arc::clone(default)));
        }
        let dir = self
            .spaces_dir
            .join(space.as_str())
            .join("packs")
            .join(&self.plugin)
            .join(pack);
        // Messages name the override relative to the workspace: a plugin passes them on, and the
        // workspace's own path is not the plugin's to know.
        let label = format!("spaces/{}/packs/{}/{pack}", space.as_str(), self.plugin);
        // One open of the directory: the copy is the directory that was checked, and one removed
        // between a look and the open gives way to the default instead of failing the call.
        let source = match DirFiles::new(&dir) {
            Ok(source) if source.root().is_dir() => source,
            Ok(_) => return Some(Ok(Arc::clone(default))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Some(Ok(Arc::clone(default)));
            }
            Err(error) => {
                return Some(Err(PluginError::pack_invalid(
                    &label,
                    format!("cannot be read: {error}"),
                )));
            }
        };
        Some(override_copy(source, &label, pack, &self.plugin).map(Arc::new))
    }

    /// Every pack's state in each of the instance's spaces that `keep` accepts, as the disk holds
    /// it now, found and checked as a call finds it (D222): `plugin-show` and the doctor report
    /// what the next call would read. An override that breaks a rule is a state with its
    /// `problem`.
    pub(crate) fn states(&self, keep: &dyn Fn(&str) -> bool) -> Vec<(String, Vec<PackState>)> {
        self.entries
            .keys()
            .map(|id| {
                let states = self
                    .spaces
                    .iter()
                    .filter(|space| keep(space.as_str()))
                    .filter_map(|space| {
                        let space_name = space.as_str().to_owned();
                        Some(match self.effective(id, space)? {
                            Ok(copy) => PackState {
                                space: space_name,
                                origin: copy.origin,
                                version: copy.version.clone(),
                                files: copy.files,
                                problem: None,
                            },
                            Err(error) => PackState {
                                space: space_name,
                                origin: PackOrigin::Override,
                                version: String::new(),
                                files: 0,
                                problem: Some((
                                    error.message().to_owned(),
                                    error.suggestion().to_owned(),
                                )),
                            },
                        })
                    })
                    .collect();
                (id.clone(), states)
            })
            .collect()
    }
}

/// A space's override, opened, checked against section 8.2's rules; `label` names it in messages.
fn override_copy(
    source: DirFiles,
    label: &str,
    id: &str,
    plugin: &str,
) -> Result<PackCopy, PluginError> {
    let report = check_pack_files(&source, ".", label, id, plugin)?;
    Ok(PackCopy {
        origin: PackOrigin::Override,
        version: report.manifest.version,
        files: report.files,
        files_source: Arc::new(source),
        root: ".".to_owned(),
        label: label.to_owned(),
    })
}
