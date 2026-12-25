//! The plugin contract: the manifest, plugin sources, packs and the versions they carry, the
//! load sequence and compiled plugins (phase 1 specification, sections 2, 3, 6, 7, 8.2 and 9.1).
//!
//! The file-only half reads `umbel-plugin.toml`, `pack.toml` and the plugin directory and
//! registers nothing. The loader runs the load sequence of section 6, with compiled plugins
//! ([`CompiledPlugin`]) and the host services they are granted ([`Services`]); the component and
//! mounted kinds arrive in the steps that follow.

mod attestation;
mod check;
mod check_targets;
mod compiled;
mod compiled_gate;
#[cfg(feature = "component")]
mod component;
mod config;
mod content;
mod doctor;
mod erasure_sweep;
mod error;
mod files;
mod grants;
mod host_call;
mod ledger;
#[cfg(all(test, feature = "store-embedded"))]
mod ledger_gate_tests;
pub(crate) mod loader;
mod manifest;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod memory_services;
#[cfg(feature = "mounted")]
mod mounted;
#[cfg(all(windows, feature = "mounted", feature = "cli"))]
pub(crate) use mounted::wait_for_mount_runtimes_exit;
mod packs;
mod pipelines;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) mod record_services;
mod skills;
mod source;
mod store_services;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_services::allows as allow_list_covers;

pub(crate) use attestation::PipelineAttestations;
pub(crate) use check::run as check_plugin;
#[cfg(feature = "testkit")]
pub(crate) use check::single_plugin_config;
#[cfg(feature = "auth")]
pub(crate) use compiled::space_unreadable;
pub use compiled::{Asset, CompiledPlugin, PluginCommand, sdk};
pub(crate) use compiled_gate::CompiledGate;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use content::file_hash as own_file_hash;
pub(crate) use doctor::{
    checks as doctor_checks, config_checks_check, first_class_check, loaded_check,
    pack_checks_check, pipelines_check,
};
pub(crate) use erasure_sweep::{Drained, ErasureDrain, ErasureSweeper};
pub use error::{PluginError, codes};
#[cfg(feature = "store-postgres")]
pub(crate) use files::compute_plugin_artifact_entry;
pub use files::{AssetFiles, DirFiles, ListLimits, Listing, MAX_FOLDER_DEPTH, PluginFiles};
#[cfg(feature = "auth")]
pub(crate) use grants::TASK_SPACE_UNREADABLE;
pub use grants::{CallServices, MAX_LOG_BYTES, MAX_PACK_READ_BYTES, Services};
pub(crate) use ledger::{Assigned, CallRecord, Invocation, InvocationSlot, Ledger, meet};
#[cfg(feature = "testkit")]
pub(crate) use loader::embedded_id;
pub(crate) use loader::{
    Catalog, GateEntry, GrantReport, Inputs, InstanceReport, LoadedPlugins, MountReport, Status,
    load,
};
pub use loader::{ORIGIN_KEY, TRUST_NOTE};
pub(crate) use manifest::to_json;
pub use manifest::{
    ApprovalDecl, Assurance, Bearer, CommandDecl, ComponentDecl, ConfigDecl, ContextDecl, Effect,
    Expose, GrantDecl, JournalDecl, JournalMode, MAX_AUTHORITY_PROMPT_CHARS, MAX_COMPONENT_BYTES,
    MAX_INSTRUCTIONS_CHARS, MAX_JOURNAL_KEEP, Manifest, MountDecl, MountTool, OutputBudget,
    PackDecl, PersonDecl, PipelineDecl, PipelineResult, PipelineStep, PluginInfo, PluginKind,
    SchemaRef, SkillDecl, TaskMode, Transport,
};
#[cfg(feature = "mounted")]
pub use mounted::{InjectionHit, mount_command_name, scan_description, scan_schema_descriptions};
pub(crate) use packs::PackState;
pub use packs::{MAX_PACK_BYTES, MAX_PACK_FILES, PackManifest, PackReport, check_pack};
pub(crate) use pipelines::PipelineState;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use record_services::scan_text as scan_record_text;
pub(crate) use skills::{
    LoadedSkill, ORIGIN_FILE, SkillFile, SkillOrigin, digest, legacy_plugin_origin_file,
    origin_file,
};
pub use skills::{MAX_SKILL_BYTES, MAX_SKILL_FILES, SkillReport, check_skill};
pub use source::{CompiledCatalog, ResolvedSource, SourceSpec, resolve_source};
pub use umbel_sdk::{
    AllServices, ClockServices, ConfigServices, ContentServices, ContentWriteServices,
    DeriveServices, DocumentServices, DocumentWriteServices, EventServices, GraphServices,
    GraphWriteServices, HostError as ServiceError, HostServices, IndexServices, IndexWriteServices,
    Level, LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices,
    PipelineAttestation, RandomServices, ReadServices, ReaderServices, RecordServices,
    RecordWriteServices,
};

/// The manifest version this host reads and `plugin new` writes (`manifest_version`): version
/// 8's keys under the number after it (phase 7 specification section 1.2, D259). Versions 1 to 8
/// are retired: the loader and `plugin check` refuse them with `MANIFEST_VERSION_RETIRED`, and
/// `plugin manifest-upgrade` moves them here. Versions 2 to 8 were additions within protocol 1
/// (D54, phase 3 section 2.3, phase 4 section 2.2, phase 5 section 2.3, the records host
/// specification section 2, phase 1 section 8.7, D241), so each reads as version 9 with no change
/// of meaning.
pub const MANIFEST_VERSION: u32 = 9;
/// Every manifest version this host reads: [`MANIFEST_VERSION`] alone (D200, D259).
pub const MANIFEST_VERSIONS: &[u32] = &[MANIFEST_VERSION];
/// The retired manifest versions `plugin manifest-upgrade` reads (phase 7 specification section
/// 1.7): their schema files stay in `schemas/` as its inputs.
pub const RETIRED_MANIFEST_VERSIONS: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8];
/// The plugin protocol version this host serves (`protocol`).
pub const PLUGIN_PROTOCOL_VERSION: u32 = 1;
/// The WIT world a component is built against.
pub const WIT_WORLD: &str = "umbel:plugin/plugin@1.1.0";
/// The pack manifest version (`pack_version`).
pub const PACK_VERSION: u32 = 1;

/// The file a plugin's manifest is read from, at the root of its source.
pub const MANIFEST_FILE: &str = "umbel-plugin.toml";

/// First name segments the host owns: no command domain or mount prefix may use one, and no
/// plugin id may be `umbel`.
pub const HOST_DOMAINS: &[&str] = &[
    "workspace",
    "space",
    "event",
    "plugin",
    "skill",
    "afd",
    "store",
    "umbel",
];

/// The grants of this host's catalog: phase 1's six, phase 2's ten (specification section 3.3)
/// and phase 3's two (phase 3 section 6.1). The store grants, memory's included, are scoped to
/// the instance's spaces and held by compiled plugins only. A grant in [`PENDING_GRANTS`] is in
/// the catalog, so a configuration may name it, but is refused as unavailable until its services
/// exist.
pub const GRANTS: &[&str] = &[
    "config",
    "log",
    "packs",
    "events",
    "clock",
    "random",
    "content",
    "content_write",
    "documents",
    "documents_write",
    "records",
    "records_write",
    "index",
    "index_write",
    "graph",
    "graph_write",
    "memory",
    "memory_write",
];

/// Grants of the catalog whose host services are not built yet (`PLUGIN_GRANT_UNAVAILABLE`), each
/// with the step that adds them. Empty since phase 3 step 4 wired `memory` and `memory_write`.
pub const PENDING_GRANTS: &[(&str, &str)] = &[];

/// Why the host cannot provide `grant`: it is pending, reserved or not in the catalog. `None` for
/// a grant of the catalog that is available.
pub(crate) fn unavailable_grant(grant: &str) -> Option<String> {
    if let Some((_, phase)) = PENDING_GRANTS.iter().find(|(name, _)| *name == grant) {
        return Some(format!("arrives with {phase}"));
    }
    if GRANTS.contains(&grant) {
        return None;
    }
    Some(
        RESERVED_GRANTS
            .iter()
            .find(|(reserved, _)| *reserved == grant)
            .map_or_else(
                || "is not in this host's catalog".to_owned(),
                |(_, phase)| format!("arrives with {phase}"),
            ),
    )
}

/// Why the host cannot provide `grant` to a plugin of `kind`: [`unavailable_grant`], plus the
/// protocol 1 rule that store grants belong to compiled plugins only (D189, phase 7 section 7.5)
/// and require a store backend in this build.
pub(crate) fn unavailable_grant_for(grant: &str, kind: PluginKind) -> Option<String> {
    if let Some(problem) = unavailable_grant(grant) {
        return Some(problem);
    }
    if crate::store::STORE_GRANTS.contains(&grant) && kind != PluginKind::Compiled {
        return Some(if kind == PluginKind::Component {
            "is held by compiled plugins only in protocol 1; no WIT world yet gives a component store imports (a later minor version of world 1 may)".to_owned()
        } else {
            format!(
                "is held by compiled plugins only in protocol 1; a {} plugin never holds store grants",
                kind.as_str()
            )
        });
    }
    if crate::store::STORE_GRANTS.contains(&grant) && !crate::store::AVAILABLE {
        return Some("needs a host built with the `store-embedded` feature".to_owned());
    }
    None
}

/// The grants whose use writes, reaches the network or reads secrets: enabling an instance is
/// not consent to them, so each needs `[plugins.<id>.grants.<grant>] allow = [...]` (D42).
/// `http` and `secrets` will join them; they are unavailable until then.
pub const ALLOW_REQUIRED_GRANTS: &[&str] = &[
    "content_write",
    "documents_write",
    "records_write",
    "index_write",
    "graph_write",
    "memory_write",
];

/// Whether `grant` needs a per-instance allow list.
pub fn needs_allow_list(grant: &str) -> bool {
    ALLOW_REQUIRED_GRANTS.contains(&grant)
}

/// Grants the architecture names and this host refuses until their phase
/// (`PLUGIN_GRANT_UNAVAILABLE`), each with the phase that adds it.
pub const RESERVED_GRANTS: &[(&str, &str)] = &[
    ("http", "the first plugin that needs outbound calls"),
    ("secrets", "the first plugin that needs secrets, by phase 5"),
];

/// Whether `name` is a grant of the catalog or one reserved for a later phase.
pub fn is_known_grant(name: &str) -> bool {
    GRANTS.contains(&name) || RESERVED_GRANTS.iter().any(|(grant, _)| *grant == name)
}

/// `^[a-z][a-z0-9]{0,31}$`: a plugin id, a domain, a mount prefix.
pub(crate) fn is_plugin_id(text: &str) -> bool {
    (1..=32).contains(&text.len())
        && text.starts_with(|c: char| c.is_ascii_lowercase())
        && text
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// `^[a-z][a-z0-9-]{0,max-1}$`: an instance id, a pack id, a skill name.
pub(crate) fn is_kebab_id(text: &str, max: usize) -> bool {
    (1..=max).contains(&text.len())
        && text.starts_with(|c: char| c.is_ascii_lowercase())
        && text
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Why `text` cannot be a domain or a mount prefix, if it cannot: the id rule, then the host's
/// own domains and the reserved CLI verbs.
pub(crate) fn domain_problem(text: &str) -> Option<String> {
    if !is_plugin_id(text) {
        return Some("must match ^[a-z][a-z0-9]{0,31}$".to_owned());
    }
    if HOST_DOMAINS.contains(&text) {
        return Some(format!("`{text}` is a host domain"));
    }
    if crate::RESERVED_VERBS.contains(&text) {
        return Some(format!("`{text}` is a reserved CLI verb"));
    }
    None
}

/// Whether `text` is a semantic version 2.0.0: `1.2.3`, with an optional `-pre` and `+build`.
pub(crate) fn is_semver(text: &str) -> bool {
    let (rest, build) = match text.split_once('+') {
        Some((rest, build)) => (rest, Some(build)),
        None => (text, None),
    };
    let (core, pre) = match rest.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (rest, None),
    };
    let numeric = |part: &str| {
        !part.is_empty()
            && part.chars().all(|c| c.is_ascii_digit())
            && (part == "0" || !part.starts_with('0'))
    };
    let identifier = |part: &str| {
        !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    };
    let core_ok = {
        let parts: Vec<&str> = core.split('.').collect();
        parts.len() == 3 && parts.iter().all(|part| numeric(part))
    };
    let pre_ok = pre.is_none_or(|pre| {
        pre.split('.').all(|part| {
            identifier(part) && (!part.chars().all(|c| c.is_ascii_digit()) || numeric(part))
        })
    });
    let build_ok = build.is_none_or(|build| build.split('.').all(identifier));
    core_ok && pre_ok && build_ok
}

#[cfg(test)]
mod tests {
    use super::is_semver;

    #[test]
    fn semantic_versions() {
        for ok in [
            "0.1.0",
            "1.2.3",
            "1.0.0-rc.1",
            "1.0.0+build.5",
            "1.0.0-a-b+c",
        ] {
            assert!(is_semver(ok), "{ok}");
        }
        for bad in [
            "1", "1.2", "01.2.3", "1.2.3.4", "1.2.3-", "1.2.3-01", "v1.2.3", "",
        ] {
            assert!(!is_semver(bad), "{bad}");
        }
    }
}
