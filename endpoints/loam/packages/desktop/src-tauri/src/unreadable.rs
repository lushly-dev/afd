//! An installed plugin whose `plugin-manifest.json` this Loam can't read, such as one with a key a newer Loam added
//! (#5670). It is left out alone: the other plugins and the model providers start. Nothing of it is changed (its saved
//! record, bundle, data and keys), and its engine never runs. It comes back once its manifest can be read.
//!
//! Only refused contents are such a case. A bundle or manifest that is missing, a link, too large or not a regular file
//! may have been changed outside Loam, so it still fails the whole desktop closed, as does any fault in
//! `desktop-state.json`, which is checked before a plugin is looked at.
use crate::desktop_state::{DesktopState, INVALID, InstalledPlugin, PERMISSIONS};
use crate::materialize::{self, installed_manifest};
use crate::mounts::{Unread, read_owner_only};
use crate::plugin_manifest;
use crate::service;
use std::path::Path;

/// A plugin left out: its id, from the saved record, and why its manifest can't be read, in Loam's own words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unreadable {
    pub id: String,
    pub reason: String,
}

/// Why `plugin`'s manifest can't be read, `None` when it can, and a code when it can't be opened safely.
pub fn refusal(data: &Path, plugin: &InstalledPlugin) -> Result<Option<String>, &'static str> {
    let (_, bytes) = installed_manifest(data, &plugin.id, &plugin.bundle_sha256)?;
    Ok(plugin_manifest::read_or_reason(&bytes).err())
}

/// Whether the manifest in a plugin's bundle, by its digest, can be read and is that plugin's.
pub fn readable(data: &Path, plugin: &str, bundle: &str) -> bool {
    installed_manifest(data, plugin, bundle)
        .ok()
        .and_then(|(_, bytes)| plugin_manifest::read(&bytes))
        .is_some_and(|(manifest, _)| manifest.plugin.id == plugin)
}

/// Stops the engine of each plugin left out and removes its login entry, which the system would otherwise start without
/// Loam. Works from the saved record alone and never runs the plugin's own program. Answers with each plugin whose
/// engine it could not confirm has stopped and will stay stopped. `service::reconcile_startup_services` registers the
/// service again once the manifest can be read.
pub fn retire_engines(
    data: &Path,
    state: &DesktopState,
    custom_data_dir: Option<&Path>,
) -> Vec<String> {
    state
        .plugins
        .iter()
        .filter_map(|plugin| Some((plugin, plugin.engine.as_ref()?)))
        .filter(|(plugin, _)| matches!(refusal(data, plugin), Ok(Some(_))))
        .filter(|(plugin, engine)| !service::retire(data, custom_data_dir, &plugin.id, engine.port))
        .map(|(plugin, _)| plugin.id.clone())
        .collect()
}

/// Moves a file-fallback bearer (D166) held only in `mounts.json` to its own owner-only key file, before that file is
/// written without the plugins left out. The entry is found by what the saved record holds of it, the engine's port and
/// proof key. A `mounts.json` or an entry that is damaged may hold the only copy, so it is an error, and nothing
/// is then written over it. None of that matters once the plugin's key file holds its key.
pub(crate) fn keep_fallback_keys(
    data: &Path,
    state: &DesktopState,
    left_out: &[Unreadable],
) -> Result<(), &'static str> {
    for plugin in &state.plugins {
        let Some(engine) = &plugin.engine else {
            continue;
        };
        let (true, Some(token), Some(proof)) =
            (engine.file_fallback, &engine.token_id, &engine.proof_key)
        else {
            continue;
        };
        if !left_out.iter().any(|each| each.id == plugin.id) {
            continue;
        }
        let instance = instance_of(data, plugin);
        // The key file known to be this plugin's, whose key is the one the saved record was committed with.
        let committed = instance
            .as_deref()
            .filter(|_| !token_shared(state, plugin, token))
            .and_then(|instance| materialize::read_mount_fallback_key(data, instance, token));
        if committed.is_some() {
            continue;
        }
        let found = bearer_at(data, engine.port, proof, instance.as_deref())?;
        let Some((instance, bearer)) = found else {
            continue;
        };
        match materialize::read_mount_fallback_key(data, &instance, token) {
            None => materialize::write_mount_fallback_key(data, &instance, token, &bearer)?,
            Some(kept) if kept == bearer => {}
            // It may be another engine's, under the same name.
            Some(_) => return Err(INVALID),
        }
    }
    Ok(())
}

/// Deletes `plugin`'s file-fallback key of `token` while its manifest can't be read. One that may be another
/// plugin's stays, owner-only.
pub(crate) fn delete_fallback_key(
    data: &Path,
    state: &DesktopState,
    plugin: &InstalledPlugin,
    token: &str,
) {
    if token_shared(state, plugin, token) {
        return;
    }
    if let Some(instance) = instance_of(data, plugin) {
        materialize::delete_mount_fallback_key(data, &instance, token);
    }
}

/// Whether another plugin has `token` too: engines choose their token ids, and a refused manifest may name the other's
/// instance, so a key file is then not known to be `plugin`'s.
fn token_shared(state: &DesktopState, plugin: &InstalledPlugin, token: &str) -> bool {
    state.plugins.iter().any(|other| {
        let held = other.engine.as_ref().and_then(|e| e.token_id.as_deref());
        other.id != plugin.id && held == Some(token)
    })
}

/// The instance `plugin`'s engine serves, which names its key file, from a manifest that is refused but is still JSON.
/// Used for nothing but to tell which key is the plugin's.
fn instance_of(data: &Path, plugin: &InstalledPlugin) -> Option<String> {
    let (_, bytes) = installed_manifest(data, &plugin.id, &plugin.bundle_sha256).ok()?;
    let manifest: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let instance = manifest.pointer("/engine/mount_app")?.as_str()?;
    plugin_manifest::app_id(instance).then(|| instance.to_owned())
}

/// The instance and bearer `mounts.json` holds for the engine, `None` when it holds none, and a code when the file can't
/// be read or an entry says only in part that it is the engine's.
fn bearer_at(
    data: &Path,
    port: u16,
    proof: &str,
    instance: Option<&str>,
) -> Result<Option<(String, String)>, &'static str> {
    let bytes = match read_owner_only(&data.join("mounts.json"), 1024 * 1024) {
        Ok(bytes) => bytes,
        Err(Unread::Missing) => return Ok(None),
        Err(Unread::Denied) => return Err(PERMISSIONS),
        Err(Unread::TooLarge) => return Err(INVALID),
    };
    let file: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let mounts = file
        .get("mounts")
        .and_then(|mounts| mounts.as_array())
        .ok_or(INVALID)?;
    let url = format!("http://127.0.0.1:{port}/mcp");
    for entry in mounts {
        let held = |key: &str| entry.get(key).and_then(|value| value.as_str());
        let named = held("instance");
        let signs = [
            held("url") == Some(url.as_str()),
            held("proof_key") == Some(proof),
            instance.is_none_or(|instance| named == Some(instance)),
        ];
        let its_own = signs[0] || signs[1] || (instance.is_some() && signs[2]);
        if !its_own || entry.get("bearer").is_none() {
            continue;
        }
        // The instance names a file, and the key is one the file's reader takes back.
        return match (named, held("bearer")) {
            (Some(named), Some(bearer))
                if signs == [true; 3]
                    && plugin_manifest::app_id(named)
                    && crate::models::key_shaped(bearer) =>
            {
                Ok(Some((named.to_owned(), bearer.to_owned())))
            }
            _ => Err(INVALID),
        };
    }
    Ok(None)
}
