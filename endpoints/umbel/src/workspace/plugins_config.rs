//! `[plugins]` of `umbel.toml`, configuration version 2 (phase 1 specification, section 9.1), with
//! version 3's grant allow lists (phase 2 section 4.1), version 4's `memory_write` policy
//! (phase 3 sections 2.4 and 3.2) and version 5's editors, erasers and two-person rule (phase 5
//! sections 8.3 and 8.4).
//!
//! Version 2 adds the plugin instances: `plugins.enabled` lists their ids in load order, and an
//! optional `[plugins.<id>]` table per instance holds its source, spaces, denied grants,
//! configuration and limits. Version 1 has no plugins: its `enabled` must stay empty.
//!
//! Everything here is a rule that needs no manifest. The rules that need the plugin's kind (a
//! limit on a mounted plugin, a `url` on a stdio mount) are checked where the manifest is read.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use serde_json::Value as Json;
use toml::{Table, Value};

use super::access::{AccessToken, ReaderEntry};
use super::config::{ConfigFile, Reader};
use super::error::WorkspaceError;
use super::space::SpaceId;
use crate::plugins::{
    JournalDecl, JournalMode, MAX_JOURNAL_KEEP, SourceSpec, domain_problem, is_kebab_id,
    is_known_grant, to_json,
};

/// The instance keys.
pub(super) const INSTANCE_KEYS: &[&str] = &[
    "source",
    "required",
    "spaces",
    "deny",
    "config",
    "limits",
    "prefix",
    "url",
    "bearer_env",
    "connect_timeout_ms",
    "timeout_ms",
    "max_result_bytes",
    "env",
];
/// The instance keys of configuration version 3, which adds `grants`.
pub(super) const INSTANCE_KEYS_V3: &[&str] = &[
    "source",
    "required",
    "spaces",
    "deny",
    "config",
    "limits",
    "prefix",
    "url",
    "bearer_env",
    "connect_timeout_ms",
    "timeout_ms",
    "max_result_bytes",
    "env",
    "grants",
];
/// The instance keys of configuration version 7, which adds `journal` (the component journal
/// specification, D196).
pub(super) const INSTANCE_KEYS_V7: &[&str] = &[
    "source",
    "required",
    "spaces",
    "deny",
    "config",
    "limits",
    "prefix",
    "url",
    "bearer_env",
    "connect_timeout_ms",
    "timeout_ms",
    "max_result_bytes",
    "env",
    "grants",
    "journal",
];
/// The keys of `[plugins.<id>.journal]`.
pub(super) const INSTANCE_JOURNAL_KEYS: &[&str] = &["mode", "keep", "commands"];
/// The keys of one `[plugins.<id>.journal.commands.<name>]` entry.
pub(super) const INSTANCE_JOURNAL_ENTRY_KEYS: &[&str] = &["mode", "keep"];
/// `grants.<grant>.allow`: the per-instance allow-list of the write grants (D42). Named in
/// versions 1 and 2, where it is accepted and reported but means nothing; configuration version 3
/// reads it.
pub(super) const INSTANCE_RESERVED: &[&str] = &["grants"];
/// The keys of one `grants.<grant>` table.
pub(super) const GRANT_KEYS: &[&str] = &["allow"];
/// The keys of `grants.memory_write` (configuration version 4): the allow list and the sharing
/// policy the host enforces (phase 3 section 3.2).
pub(super) const MEMORY_WRITE_GRANT_KEYS: &[&str] =
    &["allow", "default_access", "writers", "agents_may_share"];
/// The keys of `grants.memory_write` from configuration version 5, which adds `editors` (phase 5
/// section 8.3) and `erasers`, `erase_approvals` and `erase_approval_window_s` (section 8.4).
pub(super) const MEMORY_WRITE_GRANT_KEYS_V5: &[&str] = &[
    "allow",
    "default_access",
    "writers",
    "agents_may_share",
    "editors",
    "erasers",
    "erase_approvals",
    "erase_approval_window_s",
];
/// The keys of `grants.records_write` from configuration version 6, which adds the access set
/// the host gives a declared kind's record (the records host specification, sections 3 and 4.2).
pub(super) const RECORDS_WRITE_GRANT_KEYS_V6: &[&str] = &["allow", "default_access"];
/// The keys of `grants.records_write` from configuration version 9, which adds `writers`
/// (Ideas I1-1b): `"person"` or an explicit per-space table of principals and groups.
pub(super) const RECORDS_WRITE_GRANT_KEYS_V9: &[&str] = &["allow", "default_access", "writers"];
/// The grants configuration version 4 adds to `deny` and `grants`.
const GRANTS_V4: &[&str] = &["memory_write"];
/// Whether the allow list of `grant` names `<space>/<collection>` or `<space>/*` rather than a
/// space: `content_write` and `documents_write`.
pub(crate) fn is_collection_level(grant: &str) -> bool {
    matches!(grant, "content_write" | "documents_write")
}

/// The keys a `grants.<grant>` table holds in configuration `version`.
fn grant_keys(grant: &str, version: u32) -> &'static [&'static str] {
    match (grant, version) {
        ("memory_write", 5..) => MEMORY_WRITE_GRANT_KEYS_V5,
        ("memory_write", _) => MEMORY_WRITE_GRANT_KEYS,
        ("records_write", 9..) => RECORDS_WRITE_GRANT_KEYS_V9,
        ("records_write", 6..) => RECORDS_WRITE_GRANT_KEYS_V6,
        _ => GRANT_KEYS,
    }
}

/// Whether the table of the write grant `grant` takes `default_access` in the configuration
/// version `init` writes (`init --grant-access`, #4023): `memory_write` and `records_write`.
#[cfg(feature = "cli")]
pub(crate) fn takes_default_access(grant: &str) -> bool {
    crate::plugins::needs_allow_list(grant)
        && grant_keys(grant, super::CONFIG_VERSION).contains(&"default_access")
}

/// The component limits.
pub(super) const LIMITS_KEYS: &[&str] = &["fuel", "timeout_ms", "memory_bytes", "table_elements"];

/// The host caps on a component's per-call limits (specification section 6.2).
pub mod caps {
    /// `limits.fuel`.
    pub const FUEL: u64 = 20_000_000_000;
    /// `limits.timeout_ms`.
    pub const TIMEOUT_MS: u64 = 60_000;
    /// `limits.memory_bytes`.
    pub const MEMORY_BYTES: u64 = 1_073_741_824;
    /// `limits.table_elements`.
    pub const TABLE_ELEMENTS: u64 = 1_000_000;
    /// A mount's `connect_timeout_ms`.
    pub const CONNECT_TIMEOUT_MS: u64 = 60_000;
    /// A mount's `timeout_ms`.
    pub const CALL_TIMEOUT_MS: u64 = 300_000;
    /// A mount's `max_result_bytes`.
    pub const RESULT_BYTES: u64 = 16 * 1024 * 1024;
}

/// A component's per-call limits as the deployer set them; `None` means the host default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct Limits {
    /// Instructions of fuel.
    pub fuel: Option<u64>,
    /// The epoch deadline.
    pub timeout_ms: Option<u64>,
    /// Bytes per linear memory.
    pub memory_bytes: Option<u64>,
    /// Elements per table.
    pub table_elements: Option<u64>,
}

/// The default access set of a remembered record (`default_access`, phase 3 section 3.2).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum DefaultAccess {
    /// `["principal:<effective>"]`, the default.
    #[default]
    Private,
    /// `["space"]`: the deployer's consent to share remembered facts space-wide.
    Space,
}

impl DefaultAccess {
    /// Both, in the order above.
    pub const ALL: [Self; 2] = [Self::Private, Self::Space];

    /// The configuration spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Space => "space",
        }
    }

    /// The access spelled `text`, if any.
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|access| access.as_str() == text)
    }
}

/// `[plugins.<id>.grants.records_write] writers` (configuration version 9, Ideas I1-1b):
/// who may write records under this instance's `records_write` grant.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum RecordsWriters {
    /// Default: any caller admitted by the space's `readers` and the token's write scope.
    #[default]
    Any,
    /// `"person"`: only each space's configured `person` (plus equivalents via `person_identities`)
    /// and the sealed CLI operator (`access::is_operator`).
    Person,
    /// Explicit per-space list of principals (`<kind>:<id>`) and groups (`group:<id>`), never `*`.
    /// A space omitted from the table admits only the sealed CLI operator (fail-closed).
    BySpace(BTreeMap<String, Vec<String>>),
}

/// `[plugins.<id>.grants.memory_write]`'s sharing policy (configuration version 4, phase 3 section
/// 3.2), with version 5's editors and erasers. The host enforces it on every `memory_write` call.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct MemoryWritePolicy {
    /// The access set of a `memory-remember` with no `share`.
    pub default_access: DefaultAccess,
    /// Access tokens whose holders, acting as a person, may widen a record's access.
    pub writers: Vec<String>,
    /// Whether an agent holding a `writers` token may widen it too.
    pub agents_may_share: bool,
    /// Version 5: access tokens whose holders, as a person (`verified` over MCP), may change
    /// another principal's record (phase 5 section 8.3). Empty by default.
    pub editors: Vec<String>,
    /// Version 5: access tokens whose holders, as a verified person, may run `memory-erase`
    /// (phase 5 section 8.4). Empty by default; `space` is refused.
    pub erasers: Vec<String>,
    /// Version 5: how many distinct erasers approve one erase, 1 or 2; 1 by default.
    pub erase_approvals: u64,
    /// Version 5: how long a first eraser's request waits for the second, in seconds.
    pub erase_approval_window_s: u64,
}

impl Default for MemoryWritePolicy {
    fn default() -> Self {
        Self {
            default_access: DefaultAccess::default(),
            writers: Vec::new(),
            agents_may_share: false,
            editors: Vec::new(),
            erasers: Vec::new(),
            erase_approvals: crate::auth::DEFAULT_ERASE_APPROVALS,
            erase_approval_window_s: crate::auth::DEFAULT_ERASE_APPROVAL_WINDOW_S,
        }
    }
}

/// `[plugins.<id>.journal]`, configuration version 7 (the component journal specification,
/// section 1, D196): how the journal records a component instance's calls, chosen by the
/// deployer (D195). The plugin's kind is checked where the manifest is read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct InstanceJournal {
    /// The mode of every command `commands` does not name; `None` is `plain`.
    pub mode: Option<JournalMode>,
    /// With `mode = "digest"`: the input keys the journal keeps.
    pub keep: Vec<String>,
    /// One command's mode and kept keys, replacing the instance's whole.
    pub commands: BTreeMap<String, JournalDecl>,
}

impl InstanceJournal {
    /// The journal declaration the deployer gives `command`: its entry, else the instance's
    /// mode; `None` when neither is set.
    pub fn for_command(&self, command: &str) -> Option<JournalDecl> {
        if let Some(entry) = self.commands.get(command) {
            return Some(entry.clone());
        }
        self.mode.map(|mode| JournalDecl {
            mode,
            keep: self.keep.clone(),
            show: Vec::new(),
        })
    }
}

/// One entry of `plugins.enabled`: a plugin, its source, its configuration and its spaces.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct PluginInstance {
    /// The instance id; the plugin id by default.
    pub id: String,
    /// `compiled:<id>` or a workspace directory; `None` is the default rule.
    pub source: Option<String>,
    /// Whether a failed load stops the host; `None` is the kind's default.
    pub required: Option<bool>,
    /// The spaces the instance is enabled for; `None` is every declared space.
    pub spaces: Option<Vec<SpaceId>>,
    /// Grants withheld.
    pub deny: Vec<String>,
    /// `[plugins.<id>.grants.<grant>] allow`, configuration version 3: what each write grant may
    /// reach. `content_write` and `documents_write` list `<space>/<collection>` or `<space>/*`;
    /// `records_write`, `index_write`, `graph_write` and `memory_write` list `<space>` or `*`.
    pub allow: BTreeMap<String, Vec<String>>,
    /// `[plugins.<id>.grants.memory_write]`'s policy, configuration version 4; `None` when the
    /// instance gives `memory_write` no table.
    pub memory_write: Option<MemoryWritePolicy>,
    /// `[plugins.<id>.grants.records_write] default_access`, configuration version 6: the access
    /// set the host gives a new record of a declared kind, `private` (the writer's principal) by
    /// default, or `space` (the records host specification, section 4.2).
    pub records_default_access: DefaultAccess,
    /// `[plugins.<id>.grants.records_write] writers`, configuration version 9 (Ideas I1-1b):
    /// who may write records under this instance's `records_write` grant.
    pub records_writers: RecordsWriters,
    /// The instance configuration, an object.
    pub config: Json,
    /// A component's limits.
    pub limits: Limits,
    /// `[plugins.<id>.journal]`, configuration version 7: a component instance's journal modes,
    /// set by the deployer; `None` when the instance has no such table.
    pub journal: Option<InstanceJournal>,
    /// A mounted instance's prefix, replacing the plugin's domain.
    pub prefix: Option<String>,
    /// An HTTP mount's URL: https, or http on a loopback address.
    pub url: Option<String>,
    /// The environment variable that holds an HTTP mount's bearer token.
    pub bearer_env: Option<String>,
    /// A mount's connection timeout.
    pub connect_timeout_ms: Option<u64>,
    /// A mount's call timeout.
    pub timeout_ms: Option<u64>,
    /// A mount's result cap.
    pub max_result_bytes: Option<u64>,
    /// A stdio mount's added environment.
    pub env: BTreeMap<String, String>,
}

impl PluginInstance {
    /// The spaces the instance is enabled for, given the declared ones.
    pub fn enabled_spaces<'a>(&'a self, declared: &'a [SpaceId]) -> &'a [SpaceId] {
        self.spaces.as_deref().unwrap_or(declared)
    }
}

/// `[plugins]`.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct PluginsConfig {
    /// The instance ids, in load order.
    pub enabled: Vec<String>,
    /// The instances, in `enabled` order.
    pub instances: Vec<PluginInstance>,
}

impl PluginsConfig {
    /// Verify that every `group:<id>` in any `[plugins.<id>.grants.records_write] writers` table
    /// names a declared `[access.groups.<id>]` entry.
    pub(super) fn check_records_writer_groups(
        &self,
        declared: impl Fn(&str) -> bool,
    ) -> Result<(), WorkspaceError> {
        for instance in &self.instances {
            if let RecordsWriters::BySpace(by_space) = &instance.records_writers {
                for (space, entries) in by_space {
                    for entry in entries {
                        if let Ok(ReaderEntry::Group(id)) = ReaderEntry::parse(entry)
                            && !declared(&id)
                        {
                            return Err(WorkspaceError::config_invalid(
                                &format!(
                                    "plugins.{}.grants.records_write.writers.{space}",
                                    instance.id
                                ),
                                format!(
                                    "names group `{id}`, which no [access.groups.{id}] table declares"
                                ),
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// Every `(config_key, principal)` entry named in any `[plugins.<id>.grants.records_write]
    /// writers` per-space table, for `auth.principals`.
    #[cfg(feature = "auth")]
    pub(crate) fn records_writer_principals(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for instance in &self.instances {
            if let RecordsWriters::BySpace(by_space) = &instance.records_writers {
                for (space, writers) in by_space {
                    for entry in writers {
                        if let Ok(ReaderEntry::Principal(principal)) = ReaderEntry::parse(entry) {
                            out.push((
                                format!(
                                    "plugins.{}.grants.records_write.writers.{space}",
                                    instance.id
                                ),
                                principal,
                            ));
                        }
                    }
                }
            }
        }
        out
    }
}

impl ConfigFile {
    pub(crate) fn plugins(&self) -> Result<PluginsConfig, WorkspaceError> {
        let section = self.section("plugins")?;
        let enabled = Reader::new(section, "plugins")
            .string_array("enabled")?
            .unwrap_or_default();
        if self.version() == 1 {
            if !enabled.is_empty() {
                return Err(WorkspaceError::config_invalid(
                    "plugins.enabled",
                    "must be empty in configuration version 1; set config_version = 2 to enable plugins",
                ));
            }
            return Ok(PluginsConfig {
                enabled,
                instances: Vec::new(),
            });
        }
        // Spaces that do not validate are `spaces.valid`'s to report, not this check's.
        let declared: Option<Vec<SpaceId>> = self
            .spaces()
            .ok()
            .map(|(spaces, _)| spaces.into_iter().map(|space| space.id).collect());
        let empty = Table::new();
        let section = section.unwrap_or(&empty);
        for (index, id) in enabled.iter().enumerate() {
            let key = "plugins.enabled";
            if id == "enabled" {
                return Err(WorkspaceError::config_invalid(
                    key,
                    "must not name an instance `enabled`: [plugins.enabled] would collide with the list",
                ));
            }
            if !is_kebab_id(id, 32) {
                return Err(WorkspaceError::config_invalid(
                    key,
                    format!("entry `{id}` must match ^[a-z][a-z0-9-]{{0,31}}$"),
                ));
            }
            if enabled[..index].contains(id) {
                return Err(WorkspaceError::config_invalid(
                    key,
                    format!("names `{id}` twice"),
                ));
            }
        }
        for (id, value) in section {
            if id == "enabled" || enabled.contains(id) {
                continue;
            }
            let key = format!("plugins.{id}");
            return Err(WorkspaceError::config_invalid(
                &key,
                match value {
                    Value::Table(_) => "is configured but not listed in plugins.enabled",
                    _ => "is not a known key",
                },
            ));
        }
        if let Some(key) = self
            .scan_keys()
            .unknown
            .into_iter()
            .find(|key| key.starts_with("plugins."))
        {
            let problem = super::backends::unknown_key(self.version(), &key);
            return Err(WorkspaceError::config_invalid(&key, problem));
        }
        let instances = enabled
            .iter()
            .map(|id| instance(id, section.get(id), declared.as_deref(), self.version()))
            .collect::<Result<Vec<_>, _>>()?;
        for (index, instance) in instances.iter().enumerate() {
            if let Some(prefix) = &instance.prefix
                && instances[..index]
                    .iter()
                    .any(|other| other.prefix.as_ref() == Some(prefix))
            {
                return Err(WorkspaceError::config_invalid(
                    &format!("plugins.{}.prefix", instance.id),
                    format!("`{prefix}` is the prefix of another instance"),
                ));
            }
        }
        Ok(PluginsConfig { enabled, instances })
    }
}

fn instance(
    id: &str,
    value: Option<&Value>,
    declared: Option<&[SpaceId]>,
    version: u32,
) -> Result<PluginInstance, WorkspaceError> {
    let prefix_key = format!("plugins.{id}");
    let table = match value {
        None => None,
        Some(Value::Table(table)) => Some(table),
        Some(_) => {
            return Err(WorkspaceError::config_invalid(
                &prefix_key,
                "must be a table",
            ));
        }
    };
    let reader = Reader::new(table, &prefix_key);
    let invalid = |key: &str, problem: &str| {
        WorkspaceError::config_invalid(&format!("{prefix_key}.{key}"), problem)
    };

    let source = reader.string("source")?;
    if let Some(source) = &source {
        SourceSpec::parse(source).map_err(|problem| invalid("source", &problem))?;
    }
    let spaces = reader.string_array("spaces")?;
    let spaces = match spaces {
        None => None,
        Some(names) => {
            if names.is_empty() {
                return Err(invalid("spaces", "must name at least one space"));
            }
            let mut ids: Vec<SpaceId> = Vec::new();
            for name in &names {
                let space = SpaceId::parse(name)
                    .map_err(|problem| invalid("spaces", &format!("entry `{name}` {problem}")))?;
                if ids.contains(&space) {
                    return Err(invalid("spaces", &format!("names `{name}` twice")));
                }
                if declared.is_some_and(|declared| !declared.contains(&space)) {
                    return Err(invalid(
                        "spaces",
                        &format!("names `{name}`, which no [spaces.{name}] table declares"),
                    ));
                }
                ids.push(space);
            }
            Some(ids)
        }
    };
    let deny = reader.string_array("deny")?.unwrap_or_default();
    for (index, grant) in deny.iter().enumerate() {
        if !is_known_grant(grant) {
            return Err(invalid("deny", &format!("entry `{grant}` is not a grant")));
        }
        if version < 4 && GRANTS_V4.contains(&grant.as_str()) {
            return Err(invalid(
                "deny",
                &format!("entry `{grant}` needs config_version = 4"),
            ));
        }
        if deny[..index].contains(grant) {
            return Err(invalid("deny", &format!("names `{grant}` twice")));
        }
    }
    let (allow, memory_write, records_default_access, records_writers) = if version >= 3 {
        allow_lists(table, &prefix_key, declared, version)?
    } else {
        (
            BTreeMap::new(),
            None,
            DefaultAccess::default(),
            RecordsWriters::default(),
        )
    };
    let config = match table.and_then(|t| t.get("config")) {
        None => Json::Object(serde_json::Map::new()),
        Some(value @ Value::Table(_)) => to_json(value),
        Some(_) => return Err(invalid("config", "must be a table")),
    };
    let limits = limits(&reader, &prefix_key)?;
    let journal = if version >= 7 {
        journal(&reader, &prefix_key)?
    } else {
        None
    };
    let prefix = reader.string("prefix")?;
    if let Some(problem) = prefix.as_deref().and_then(domain_problem) {
        return Err(invalid("prefix", &problem));
    }
    let url = reader.string("url")?;
    if let Some(url) = &url {
        check_url(url).map_err(|problem| invalid("url", &problem))?;
    }
    let bearer_env = reader.string("bearer_env")?;
    if bearer_env.as_deref().is_some_and(|name| !is_env_name(name)) {
        return Err(invalid(
            "bearer_env",
            "must be an environment variable name such as TICKETS_TOKEN",
        ));
    }
    let mut env = BTreeMap::new();
    if let Some(vars) = table.and_then(|t| t.get("env")) {
        let Value::Table(vars) = vars else {
            return Err(invalid("env", "must be a table of strings"));
        };
        for (name, value) in vars {
            match value {
                Value::String(text) if is_env_name(name) && !text.contains('\0') => {
                    env.insert(name.clone(), text.clone());
                }
                _ => {
                    return Err(invalid(
                        "env",
                        &format!("`{name}` must be a variable name with a text value"),
                    ));
                }
            }
        }
    }
    Ok(PluginInstance {
        id: id.to_owned(),
        source,
        required: reader.boolean("required")?,
        spaces,
        deny,
        allow,
        memory_write,
        records_default_access,
        records_writers,
        config,
        limits,
        journal,
        prefix,
        url,
        bearer_env,
        connect_timeout_ms: reader.integer(
            "connect_timeout_ms",
            1,
            to_i64(caps::CONNECT_TIMEOUT_MS),
        )?,
        timeout_ms: reader.integer("timeout_ms", 1, to_i64(caps::CALL_TIMEOUT_MS))?,
        max_result_bytes: reader.integer("max_result_bytes", 1, to_i64(caps::RESULT_BYTES))?,
        env,
    })
}

/// An instance's allow lists by grant, its `memory_write` policy when it has one, its
/// `records_write` default access, and its `records_write` writers policy.
type AllowLists = (
    BTreeMap<String, Vec<String>>,
    Option<MemoryWritePolicy>,
    DefaultAccess,
    RecordsWriters,
);

/// `grants.<grant>.allow` of one instance (configuration version 3), the `memory_write` policy
/// of version 4, the `records_write` default access of version 6 and `records_write` writers of
/// version 9.
fn allow_lists(
    table: Option<&Table>,
    prefix_key: &str,
    declared: Option<&[SpaceId]>,
    version: u32,
) -> Result<AllowLists, WorkspaceError> {
    let key = format!("{prefix_key}.grants");
    let mut memory_write = None;
    let mut records_default_access = DefaultAccess::default();
    let mut records_writers = RecordsWriters::default();
    let grants = match table.and_then(|t| t.get("grants")) {
        None => {
            return Ok((
                BTreeMap::new(),
                None,
                records_default_access,
                records_writers,
            ));
        }
        Some(Value::Table(grants)) => grants,
        Some(_) => return Err(WorkspaceError::config_invalid(&key, "must be a table")),
    };
    let mut lists = BTreeMap::new();
    for (grant, value) in grants {
        let grant_key = format!("{key}.{grant}");
        if version < 4 && GRANTS_V4.contains(&grant.as_str()) {
            return Err(WorkspaceError::config_invalid(
                &grant_key,
                "needs config_version = 4",
            ));
        }
        if !crate::plugins::needs_allow_list(grant) {
            return Err(WorkspaceError::config_invalid(
                &grant_key,
                format!(
                    "takes no allow list: only {} do",
                    crate::plugins::ALLOW_REQUIRED_GRANTS.join(", ")
                ),
            ));
        }
        let Value::Table(entry) = value else {
            return Err(WorkspaceError::config_invalid(
                &grant_key,
                "must be a table with an allow list",
            ));
        };
        let known = grant_keys(grant, version);
        if let Some(unknown) = entry.keys().find(|k| !known.contains(&k.as_str())) {
            return Err(WorkspaceError::config_invalid(
                &format!("{grant_key}.{unknown}"),
                if grant == "records_write" {
                    if RECORDS_WRITE_GRANT_KEYS_V6.contains(&unknown.as_str()) {
                        "needs config_version = 6"
                    } else if RECORDS_WRITE_GRANT_KEYS_V9.contains(&unknown.as_str()) {
                        "needs config_version = 9"
                    } else if version >= 9 {
                        "is not a known key; the records_write table holds allow, default_access and writers"
                    } else if version >= 6 {
                        "is not a known key; the records_write table holds allow and default_access"
                    } else {
                        "is not a known key; a grant table holds only `allow`"
                    }
                } else if grant != "memory_write" {
                    "is not a known key; a grant table holds only `allow`"
                } else if MEMORY_WRITE_GRANT_KEYS_V5.contains(&unknown.as_str()) {
                    "needs config_version = 5"
                } else if version >= 5 {
                    "is not a known key; the memory_write table holds allow, default_access, writers, agents_may_share, editors, erasers, erase_approvals and erase_approval_window_s"
                } else {
                    "is not a known key; the memory_write table holds allow, default_access, writers and agents_may_share"
                },
            ));
        }
        if grant == "memory_write" {
            memory_write = Some(memory_write_policy(entry, &grant_key)?);
        }
        if grant == "records_write" {
            records_default_access = default_access(entry, &grant_key)?;
            if version >= 9 {
                records_writers = parse_records_writers(entry, &grant_key, declared)?;
            }
        }
        let allow_key = format!("{grant_key}.allow");
        let entries = Reader::new(Some(entry), &grant_key)
            .string_array("allow")?
            .ok_or_else(|| {
                WorkspaceError::config_invalid(
                    &allow_key,
                    "is required: list what the grant may reach",
                )
            })?;
        if entries.is_empty() {
            return Err(WorkspaceError::config_invalid(
                &allow_key,
                "must name at least one entry",
            ));
        }
        for (index, text) in entries.iter().enumerate() {
            if entries[..index].contains(text) {
                return Err(WorkspaceError::config_invalid(
                    &allow_key,
                    format!("names `{text}` twice"),
                ));
            }
            let collection_level = is_collection_level(grant);
            let space = if collection_level {
                match text.split_once('/') {
                    Some((space, "*")) => space,
                    Some((space, collection)) if SpaceId::is_valid(collection) => space,
                    _ => {
                        return Err(WorkspaceError::config_invalid(
                            &allow_key,
                            format!("entry `{text}` must be <space>/<collection> or <space>/*"),
                        ));
                    }
                }
            } else if text == "*" {
                continue;
            } else {
                text.as_str()
            };
            if !SpaceId::is_valid(space) {
                return Err(WorkspaceError::config_invalid(
                    &allow_key,
                    if collection_level {
                        format!("entry `{text}` must be <space>/<collection> or <space>/*")
                    } else {
                        format!("entry `{text}` must be a space id or *")
                    },
                ));
            }
            if declared.is_some_and(|declared| !declared.iter().any(|d| d.as_str() == space)) {
                return Err(WorkspaceError::config_invalid(
                    &allow_key,
                    format!(
                        "entry `{text}` names `{space}`, which no [spaces.{space}] table declares"
                    ),
                ));
            }
        }
        lists.insert(grant.clone(), entries);
    }
    Ok((lists, memory_write, records_default_access, records_writers))
}

/// `writers` of `grants.records_write` (configuration version 9, Ideas I1-1b): omitted (`Any`),
/// `"person"`, or a per-space table of principals and groups (never `*`).
fn parse_records_writers(
    entry: &Table,
    grant_key: &str,
    declared: Option<&[SpaceId]>,
) -> Result<RecordsWriters, WorkspaceError> {
    let key = format!("{grant_key}.writers");
    let Some(value) = entry.get("writers") else {
        return Ok(RecordsWriters::Any);
    };
    match value {
        Value::String(text) if text == "person" => Ok(RecordsWriters::Person),
        Value::String(_) => Err(WorkspaceError::config_invalid(
            &key,
            "must be \"person\" or a per-space table of principals and groups",
        )),
        Value::Table(spaces) => {
            let mut by_space = BTreeMap::new();
            for (space, writers_value) in spaces {
                let space_key = format!("{key}.{space}");
                if !SpaceId::is_valid(space) {
                    return Err(WorkspaceError::config_invalid(
                        &space_key,
                        "must name a valid space id",
                    ));
                }
                if declared.is_some_and(|declared| !declared.iter().any(|d| d.as_str() == space)) {
                    return Err(WorkspaceError::config_invalid(
                        &space_key,
                        format!("names `{space}`, which no [spaces.{space}] table declares"),
                    ));
                }
                let Value::Array(items) = writers_value else {
                    return Err(WorkspaceError::config_invalid(
                        &space_key,
                        "must be an array of principals or groups",
                    ));
                };
                let mut entries = Vec::with_capacity(items.len());
                for item in items {
                    let Value::String(text) = item else {
                        return Err(WorkspaceError::config_invalid(
                            &space_key,
                            "must hold only strings",
                        ));
                    };
                    match ReaderEntry::parse(text).map_err(|_| {
                        WorkspaceError::config_invalid(
                            &space_key,
                            format!(
                                "entry `{text}` must be a principal string <kind>:<id> or group:<id>"
                            ),
                        )
                    })? {
                        ReaderEntry::Anyone => {
                            return Err(WorkspaceError::config_invalid(
                                &space_key,
                                "must not hold `*`: writers are named by principal or group, or omit writers to admit every reader",
                            ));
                        }
                        ReaderEntry::Principal(_) | ReaderEntry::Group(_) => {}
                    }
                    if entries.contains(text) {
                        return Err(WorkspaceError::config_invalid(
                            &space_key,
                            format!("names `{text}` twice"),
                        ));
                    }
                    entries.push(text.clone());
                }
                by_space.insert(space.clone(), entries);
            }
            Ok(RecordsWriters::BySpace(by_space))
        }
        _ => Err(WorkspaceError::config_invalid(
            &key,
            "must be \"person\" or a per-space table of principals and groups",
        )),
    }
}

/// `default_access` of a grant table: `private` (the default) or `space`.
fn default_access(entry: &Table, grant_key: &str) -> Result<DefaultAccess, WorkspaceError> {
    match Reader::new(Some(entry), grant_key).string("default_access")? {
        None => Ok(DefaultAccess::Private),
        Some(text) => DefaultAccess::parse(&text).ok_or_else(|| {
            WorkspaceError::config_invalid(
                &format!("{grant_key}.default_access"),
                "must be \"private\" or \"space\"",
            )
        }),
    }
}

/// `default_access`, `writers` and `agents_may_share` of `grants.memory_write` (phase 3 section
/// 3.2).
fn memory_write_policy(
    entry: &Table,
    grant_key: &str,
) -> Result<MemoryWritePolicy, WorkspaceError> {
    let reader = Reader::new(Some(entry), grant_key);
    let default_access = default_access(entry, grant_key)?;
    let tokens = |name: &str| -> Result<Vec<String>, WorkspaceError> {
        let key = format!("{grant_key}.{name}");
        let tokens = reader.string_array(name)?.unwrap_or_default();
        for (index, token) in tokens.iter().enumerate() {
            AccessToken::parse(token)
                .map_err(|problem| WorkspaceError::config_invalid(&key, problem))?;
            if tokens[..index].contains(token) {
                return Err(WorkspaceError::config_invalid(
                    &key,
                    format!("names `{token}` twice"),
                ));
            }
        }
        Ok(tokens)
    };
    let erasers = tokens("erasers")?;
    if erasers.iter().any(|token| token == "space") {
        return Err(WorkspaceError::config_invalid(
            &format!("{grant_key}.erasers"),
            "must not hold `space`: erasing reaches every principal's records, so erasers are named by group or principal",
        ));
    }
    let editors = tokens("editors")?;
    if editors.iter().any(|token| token == "space") {
        return Err(WorkspaceError::config_invalid(
            &format!("{grant_key}.editors"),
            "must not hold `space`: an editor changes other people's records, so editors are named by group or principal (phase 5 section 8.3)",
        ));
    }
    let defaults = MemoryWritePolicy::default();
    Ok(MemoryWritePolicy {
        default_access,
        writers: tokens("writers")?,
        agents_may_share: reader.boolean("agents_may_share")?.unwrap_or(false),
        editors,
        erasers,
        erase_approvals: reader
            .integer("erase_approvals", 1, 2)?
            .unwrap_or(defaults.erase_approvals),
        erase_approval_window_s: reader
            .integer(
                "erase_approval_window_s",
                to_i64(crate::auth::MIN_ERASE_APPROVAL_WINDOW_S),
                to_i64(crate::auth::MAX_ERASE_APPROVAL_WINDOW_S),
            )?
            .unwrap_or(defaults.erase_approval_window_s),
    })
}

fn to_i64(cap: u64) -> i64 {
    i64::try_from(cap).unwrap_or(i64::MAX)
}

fn limits(instance: &Reader<'_>, prefix_key: &str) -> Result<Limits, WorkspaceError> {
    let key = format!("{prefix_key}.limits");
    let table = match instance.table_value("limits") {
        None => None,
        Some(Value::Table(table)) => Some(table),
        Some(_) => return Err(WorkspaceError::config_invalid(&key, "must be a table")),
    };
    let reader = Reader::new(table, &key);
    Ok(Limits {
        fuel: reader.integer("fuel", 1, to_i64(caps::FUEL))?,
        timeout_ms: reader.integer("timeout_ms", 1, to_i64(caps::TIMEOUT_MS))?,
        // One 64 KiB WebAssembly page is the smallest memory a component can have.
        memory_bytes: reader.integer("memory_bytes", 65_536, to_i64(caps::MEMORY_BYTES))?,
        table_elements: reader.integer("table_elements", 1, to_i64(caps::TABLE_ELEMENTS))?,
    })
}

/// `[plugins.<id>.journal]` (the component journal specification, section 1).
fn journal(
    instance: &Reader<'_>,
    prefix_key: &str,
) -> Result<Option<InstanceJournal>, WorkspaceError> {
    let key = format!("{prefix_key}.journal");
    let table = match instance.table_value("journal") {
        None => return Ok(None),
        Some(Value::Table(table)) => table,
        Some(_) => return Err(WorkspaceError::config_invalid(&key, "must be a table")),
    };
    let (mode, keep) = journal_mode(table, &key, false)?;
    let mut commands = BTreeMap::new();
    match table.get("commands") {
        None => {}
        Some(Value::Table(entries)) => {
            for (name, value) in entries {
                let entry_key = format!("{key}.commands.{name}");
                afd::validate_command_name(name).map_err(|problem| {
                    WorkspaceError::config_invalid(
                        &entry_key,
                        format!("is not a command name: {problem}"),
                    )
                })?;
                let Value::Table(entry) = value else {
                    return Err(WorkspaceError::config_invalid(
                        &entry_key,
                        "must be a table: { mode, keep }",
                    ));
                };
                let (mode, keep) = journal_mode(entry, &entry_key, true)?;
                let mode = mode.unwrap_or(JournalMode::Plain);
                commands.insert(
                    name.clone(),
                    JournalDecl {
                        mode,
                        keep,
                        show: Vec::new(),
                    },
                );
            }
        }
        Some(_) => {
            return Err(WorkspaceError::config_invalid(
                &format!("{key}.commands"),
                "must be a table from a command name to { mode, keep }",
            ));
        }
    }
    Ok(Some(InstanceJournal {
        mode,
        keep,
        commands,
    }))
}

/// `mode` and `keep` of the journal table or one command entry, `required` for an entry.
fn journal_mode(
    table: &Table,
    key: &str,
    required: bool,
) -> Result<(Option<JournalMode>, Vec<String>), WorkspaceError> {
    let reader = Reader::new(Some(table), key);
    let mode = match reader.string("mode")?.as_deref() {
        Some("digest") => Some(JournalMode::Digest),
        Some("plain") => Some(JournalMode::Plain),
        Some(_) => {
            return Err(WorkspaceError::config_invalid(
                &format!("{key}.mode"),
                "must be \"digest\" or \"plain\"",
            ));
        }
        None if required => {
            return Err(WorkspaceError::config_invalid(
                &format!("{key}.mode"),
                "is required: \"digest\" or \"plain\"",
            ));
        }
        None => None,
    };
    let keep = reader.string_array("keep")?;
    let keep_key = format!("{key}.keep");
    if keep.is_some() && mode != Some(JournalMode::Digest) {
        return Err(WorkspaceError::config_invalid(
            &keep_key,
            "goes with mode = \"digest\" only: a plain entry keeps its whole input",
        ));
    }
    let keep = keep.unwrap_or_default();
    if keep.len() > MAX_JOURNAL_KEEP {
        return Err(WorkspaceError::config_invalid(
            &keep_key,
            format!("names {} keys; the limit is {MAX_JOURNAL_KEEP}", keep.len()),
        ));
    }
    for (index, name) in keep.iter().enumerate() {
        if keep[..index].contains(name) {
            return Err(WorkspaceError::config_invalid(
                &keep_key,
                format!("names `{name}` twice"),
            ));
        }
    }
    Ok((mode, keep))
}

pub(super) fn is_env_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// An HTTP mount's URL: https, or http on a loopback address; no credentials in it.
fn check_url(url: &str) -> Result<(), String> {
    const SHAPE: &str = "must be an https URL, or an http URL on a loopback address";
    let (https, rest) = match (url.strip_prefix("https://"), url.strip_prefix("http://")) {
        (Some(rest), _) => (true, rest),
        (_, Some(rest)) => (false, rest),
        _ => return Err(SHAPE.to_owned()),
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty()
        || authority.contains('@')
        || url.contains(char::is_whitespace)
        || url.contains('\0')
    {
        return Err("must hold a host, no credentials and no whitespace".to_owned());
    }
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (ip, tail) = bracketed
            .split_once(']')
            .ok_or("holds an IPv6 literal that is not closed with ]")?;
        ip.parse::<Ipv6Addr>()
            .map_err(|_| "holds a host that is not a valid IPv6 address".to_owned())?;
        let port = if tail.is_empty() {
            None
        } else if let Some(port) = tail.strip_prefix(':') {
            Some(port)
        } else {
            return Err(
                "holds unexpected characters after the closing ] of an IPv6 literal".to_owned(),
            );
        };
        (ip, port)
    } else {
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        };
        if host.is_empty()
            || !host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-".contains(c))
        {
            return Err("holds a host that is not a name or an IP literal".to_owned());
        }
        (host, port)
    };
    if port.is_some_and(|port| {
        !port.bytes().all(|b| b.is_ascii_digit()) || matches!(port.parse::<u16>(), Err(_) | Ok(0))
    }) {
        return Err("holds a port that is not a number from 1 to 65535".to_owned());
    }
    if https {
        return Ok(());
    }
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback() || ip == IpAddr::V4(Ipv4Addr::LOCALHOST));
    if loopback {
        Ok(())
    } else {
        Err(format!("{SHAPE}; `{host}` is not loopback"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_are_https_or_loopback_http() {
        for ok in [
            "https://tickets.example.com/mcp",
            "https://example.com:8443/mcp?x=1",
            "http://127.0.0.1:9000/mcp",
            "http://localhost/mcp",
            "http://[::1]:9000/mcp",
            "http://[::1]/mcp",
            "https://[2001:db8::1]:8443/mcp",
            "https://example.com:1/mcp",
            "https://example.com:65535/mcp",
        ] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://example.com/mcp",
            "ftp://x",
            "https://",
            "https://user:pw@example.com/",
            "https://example.com:99999/",
            "example.com/mcp",
            "http://[::1/mcp",
            "https://exa mple.com/",
            "http://[::1]8080/mcp",
            "https://a:b:80/mcp",
            "https://example.com:0/mcp",
            "http://127.0.0.1:0/mcp",
            "http://[::1]:0/mcp",
            "https://[not-ipv6]/mcp",
            "https://[]/mcp",
            "https://example.com:+80/mcp",
            "https://example.com:/mcp",
            "http://::1/mcp",
        ] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }
}
