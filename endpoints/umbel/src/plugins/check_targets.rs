//! What the sealed doctor hands to a compiled plugin's own checks: each space override of a
//! pack (`plugins.pack_checks`, D172) and each instance's configuration
//! (`plugins.config_checks`, D206), with the services the check runs under.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use super::compiled::CompiledPlugin;
use super::grants::Services;
use super::loader::{InstanceReport, LoadedPlugins};
use super::packs::{PackOrigin, PackSet, PackState};

/// One compiled instance, and what checking its configuration needs.
#[derive(Clone)]
pub(crate) struct ConfigCheck {
    pub instance: String,
    pub required: bool,
    pub plugin: Arc<dyn CompiledPlugin>,
    pub services: Services,
    pub in_flight: Arc<tokio::sync::Mutex<()>>,
    /// The space the check runs in: `None` for the workspace's default space, else the
    /// instance's first enabled space when the default is not one of its spaces.
    pub space: Option<String>,
}

impl ConfigCheck {
    /// Run the plugin's own check of its configuration: `None` when the plugin offers none.
    pub(crate) fn run(&self) -> Option<Value> {
        let input = match &self.space {
            Some(space) => serde_json::json!({ "space": space }),
            None => serde_json::json!({}),
        };
        let services = self.services.call(&input, &afd::CommandContext::default());
        self.plugin.check_config(services)
    }
}

impl std::fmt::Debug for ConfigCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConfigCheck")
            .field("instance", &self.instance)
            .field("required", &self.required)
            .finish_non_exhaustive()
    }
}

impl PartialEq for ConfigCheck {
    fn eq(&self, other: &Self) -> bool {
        (&self.instance, self.required, &self.space)
            == (&other.instance, other.required, &other.space)
    }
}

/// One space override of one compiled instance's pack, and what checking it needs (D172).
#[derive(Clone)]
pub(crate) struct PackCheck {
    pub instance: String,
    pub required: bool,
    pub pack: String,
    pub space: String,
    pub plugin: Arc<dyn CompiledPlugin>,
    pub services: Services,
    pub in_flight: Arc<tokio::sync::Mutex<()>>,
}

impl PackCheck {
    /// Run the plugin's own check against the override: `None` when the plugin offers none.
    pub(crate) fn run(&self) -> Option<Value> {
        let input = serde_json::json!({ "space": self.space });
        let services = self.services.call(&input, &afd::CommandContext::default());
        self.plugin.check_pack(&self.pack, services)
    }
}

impl std::fmt::Debug for PackCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PackCheck")
            .field("instance", &self.instance)
            .field("required", &self.required)
            .field("pack", &self.pack)
            .field("space", &self.space)
            .finish_non_exhaustive()
    }
}

impl PartialEq for PackCheck {
    fn eq(&self, other: &Self) -> bool {
        (&self.instance, self.required, &self.pack, &self.space)
            == (&other.instance, other.required, &other.pack, &other.space)
    }
}

/// The live packs of one loaded instance, shared with its calls, so the reports resolve each
/// space's pack as a call does (D222). Compared by identity: two reports hold the same set.
#[derive(Clone)]
pub(crate) struct LivePacks(pub Arc<PackSet>);

impl std::fmt::Debug for LivePacks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LivePacks").finish_non_exhaustive()
    }
}

impl PartialEq for LivePacks {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// Each `(pack, space)`'s lock, which keeps two reports from running its check at once.
type InFlight = BTreeMap<(String, String), Arc<tokio::sync::Mutex<()>>>;

/// One compiled instance whose space overrides the doctor's `plugins.pack_checks` hands to the
/// plugin's own check (D172). The overrides are found when the doctor runs, as a call finds them
/// (D222), so one added after start is checked and one removed is not.
#[derive(Clone)]
pub(crate) struct PackCheckSource {
    pub instance: String,
    pub required: bool,
    pub packs: LivePacks,
    pub plugin: Arc<dyn CompiledPlugin>,
    pub services: Services,
    /// Each `(pack, space)`'s check in flight, kept across reports (`run_plugin_check`). Only
    /// ever inserted into, and bounded by the packs times the instance's spaces, both fixed at
    /// `seal`.
    in_flight: Arc<Mutex<InFlight>>,
}

impl PackCheckSource {
    pub(crate) fn new(
        instance: String,
        required: bool,
        packs: LivePacks,
        plugin: Arc<dyn CompiledPlugin>,
        services: Services,
    ) -> Self {
        Self {
            instance,
            required,
            packs,
            plugin,
            services,
            in_flight: Arc::default(),
        }
    }

    /// One check per space override that is valid now, in pack and space order, and how many
    /// overrides break the host's rules for a pack: those are not handed to the plugin, since
    /// the doctor's `plugins.packs` reports them. Reads the disk: call it off the runtime.
    pub(crate) fn targets(&self) -> (Vec<PackCheck>, usize) {
        let set = &self.packs.0;
        let mut targets = Vec::new();
        let mut broken = 0;
        for pack in set.ids() {
            for space in set.spaces() {
                let copy = match set.effective(pack, space) {
                    Some(Ok(copy)) => copy,
                    Some(Err(_)) => {
                        broken += 1;
                        continue;
                    }
                    None => continue,
                };
                if copy.origin != PackOrigin::Override {
                    continue;
                }
                let key = (pack.to_owned(), space.as_str().to_owned());
                let in_flight = {
                    let mut map = self
                        .in_flight
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    Arc::clone(map.entry(key).or_default())
                };
                targets.push(PackCheck {
                    instance: self.instance.clone(),
                    required: self.required,
                    pack: pack.to_owned(),
                    space: space.as_str().to_owned(),
                    plugin: Arc::clone(&self.plugin),
                    services: self.services.clone(),
                    in_flight,
                });
            }
        }
        (targets, broken)
    }
}

impl std::fmt::Debug for PackCheckSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PackCheckSource")
            .field("instance", &self.instance)
            .field("required", &self.required)
            .finish_non_exhaustive()
    }
}

impl PartialEq for PackCheckSource {
    fn eq(&self, other: &Self) -> bool {
        (&self.instance, self.required, &self.packs)
            == (&other.instance, other.required, &other.packs)
    }
}

impl LoadedPlugins {
    /// Each pack of `instance` with how each of its spaces that `keep` accepts is served now,
    /// found and checked as a call finds it (D222); for an instance that did not load, what its
    /// report holds. Reads the disk for a loaded instance: call it off the runtime.
    pub(crate) fn pack_states(
        &self,
        instance: &InstanceReport,
        keep: &dyn Fn(&str) -> bool,
    ) -> Vec<(String, Vec<PackState>)> {
        match self.live_packs.get(&instance.id) {
            Some(packs) => packs.0.states(keep),
            None => instance
                .packs
                .iter()
                .map(|(id, states)| {
                    let kept = states.iter().filter(|s| keep(&s.space)).cloned().collect();
                    (id.clone(), kept)
                })
                .collect(),
        }
    }
}
