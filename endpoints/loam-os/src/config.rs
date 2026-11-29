//! The operator's configuration (`[plugins.loamos.config]` in `umbel.toml`) and the semantic rules
//! its JSON Schema cannot state.
//!
//! Umbel checks the shape against `schemas/config.schema.json` when the workspace opens. What is
//! left is here: an image is pinned by digest, a repository names an image and a size that exist,
//! and the configured disk can hold the most machines of the largest size. The doctor runs these
//! through the plugin's `check_config` (`plugins.config_checks`, Umbel D206), and `host-status`
//! refuses nothing on their account, so a host with a bad file still says what it has.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Value, json};

/// The whole configuration.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    /// The container runtime.
    pub runtime: RuntimeConfig,
    /// Session images by name.
    pub images: BTreeMap<String, Image>,
    /// Machine sizes by name.
    pub sizes: BTreeMap<String, Size>,
    /// Network policies by name.
    pub policies: BTreeMap<String, Policy>,
    /// Repositories by name.
    pub repositories: BTreeMap<String, Repository>,
    /// How many machines and how much disk.
    pub capacity: Capacity,
    /// How long records and logs are kept.
    pub retention: Retention,
    /// How long a machine lives before the reaper may destroy it when idle.
    pub ttl_minutes: Ttl,
    /// What every machine gets that no caller chooses: its user and where its volumes are
    /// mounted.
    pub machine: MachineConfig,
    /// What every run's steps get.
    pub steps: StepsConfig,
    /// The files a run hands back.
    pub outputs: OutputsConfig,
    /// Regular expressions for values that look like a credential, which `run-start` refuses.
    pub secret_patterns: Vec<String>,
}

/// The longest a step may run, in seconds, when the operator names none: six hours, since a cold
/// `pnpm verify --all` took up to 12,716 s in M0's measurements on the lane host (the M1 plan's
/// "What M0 measured that changes the plan").
pub const DEFAULT_MAX_TIMEOUT_SECONDS: u64 = 6 * 60 * 60;

/// What every run's steps get.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct StepsConfig {
    /// The longest a step may run: `run-start` refuses a `timeoutSeconds` above it, and a step
    /// that names none gets it.
    pub max_timeout_seconds: u64,
}

impl Default for StepsConfig {
    fn default() -> Self {
        Self {
            max_timeout_seconds: DEFAULT_MAX_TIMEOUT_SECONDS,
        }
    }
}

/// The files a run hands back.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct OutputsConfig {
    /// The largest output the host copies out of a machine.
    pub max_bytes: u64,
}

impl Default for OutputsConfig {
    fn default() -> Self {
        Self {
            max_bytes: 100 << 20,
        }
    }
}

/// Which container runtime, and how to reach it.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RuntimeConfig {
    /// `docker` or `podman`.
    pub kind: RuntimeKind,
    /// The program; the kind's name when absent.
    pub command: Option<String>,
    /// How long one call may take.
    pub timeout_ms: u64,
    /// The virtual machine the engine runs in, when the host measures and trims disk inside it;
    /// none for an engine the host's own computer runs or one it cannot reach (Docker Desktop).
    pub vm: Option<VmConfig>,
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self {
            kind: RuntimeKind::Docker,
            command: None,
            timeout_ms: 5000,
            vm: None,
        }
    }
}

impl RuntimeConfig {
    /// The program to run.
    pub fn program(&self) -> &str {
        self.command.as_deref().unwrap_or(self.kind.as_str())
    }

    /// The runtime's virtual machine, as the runtime drives it.
    pub fn vm(&self) -> Option<crate::runtime::Vm> {
        self.vm.as_ref().map(|vm| match vm.kind {
            VmKind::Colima => crate::runtime::Vm::Colima {
                program: vm.command.clone().unwrap_or_else(|| "colima".to_owned()),
                profile: vm.profile.clone(),
            },
        })
    }
}

/// The virtual machine a runtime's engine runs in.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VmConfig {
    /// Which kind: `colima`.
    pub kind: VmKind,
    /// Its profile.
    #[serde(default = "default_profile")]
    pub profile: String,
    /// Its program; the kind's name when absent.
    #[serde(default)]
    pub command: Option<String>,
}

fn default_profile() -> String {
    "default".to_owned()
}

/// The virtual machines the host measures inside.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VmKind {
    /// Colima's Lima virtual machine.
    Colima,
}

/// The runtimes whose command line the host speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeKind {
    /// Docker Engine or Docker Desktop.
    Docker,
    /// Podman.
    Podman,
}

impl RuntimeKind {
    /// The kind's name, which is also its program's.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Podman => "podman",
        }
    }
}

/// A session image.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Image {
    /// `<name>@sha256:<64 hex>`.
    pub reference: String,
    /// Tool versions by tool.
    #[serde(default)]
    pub toolchain: BTreeMap<String, String>,
}

impl Image {
    /// The digest part of the reference, when it is `<name>@sha256:<64 lowercase hex>` with a
    /// name that is not empty and holds no whitespace.
    pub fn digest(&self) -> Option<&str> {
        let (name, digest) = self.reference.split_once('@')?;
        if name.is_empty() || name.chars().any(char::is_whitespace) {
            return None;
        }
        let hex = digest.strip_prefix("sha256:")?;
        (hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
        .then_some(digest)
    }
}

/// A machine size.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Size {
    /// Processors.
    pub cpus: f64,
    /// Memory.
    pub memory_gb: f64,
    /// Disk.
    pub disk_gb: f64,
}

/// A network policy.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    /// The hosts it allows.
    pub hosts: Vec<String>,
}

/// A repository.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Repository {
    /// Where commits come from.
    pub source: String,
    /// The base branch.
    #[serde(default = "main")]
    pub base: String,
    /// An image name.
    pub image: String,
    /// A size name.
    pub size: String,
    /// The steps a checkpoint is made from (M2).
    #[serde(default)]
    pub checkpoint_steps: Option<Vec<String>>,
}

fn main() -> String {
    "main".to_owned()
}

/// Capacity.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Capacity {
    /// The most machines at once.
    pub machines: u32,
    /// The disk all machines may use.
    pub disk_gb: Option<f64>,
    /// The free disk below which a machine is refused.
    pub min_free_disk_gb: f64,
}

impl Default for Capacity {
    fn default() -> Self {
        Self {
            machines: 1,
            disk_gb: None,
            min_free_disk_gb: 20.0,
        }
    }
}

/// Retention.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Retention {
    /// Days a run's or a machine's record is kept.
    pub records_days: u32,
    /// Days a run's log is kept.
    pub logs_days: u32,
}

impl Default for Retention {
    fn default() -> Self {
        Self {
            records_days: 30,
            logs_days: 7,
        }
    }
}

/// A machine's time to live, in minutes.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Ttl {
    /// What a machine gets when its caller names none.
    pub default: u32,
    /// The most a caller may ask for.
    pub max: u32,
}

impl Default for Ttl {
    fn default() -> Self {
        Self {
            default: 120,
            max: 480,
        }
    }
}

/// What every machine gets, set by the operator and never by a caller.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MachineConfig {
    /// The user steps run as; the image's own user when absent.
    pub user: Option<String>,
    /// Where each volume is mounted inside the machine.
    pub mounts: MountPaths,
}

/// Where a machine's three volumes are mounted, absolute paths inside it.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MountPaths {
    /// The checkout.
    pub work: String,
    /// Build output, kept while the machine lives.
    pub build: String,
    /// Package caches, shared by the repository's machines until M2.
    pub downloads: String,
}

impl Default for MountPaths {
    fn default() -> Self {
        Self {
            work: "/loam/work".to_owned(),
            build: "/loam/build".to_owned(),
            downloads: "/loam/downloads".to_owned(),
        }
    }
}

impl MountPaths {
    /// The path of the mount `name` (one of [`crate::runtime::MOUNTS`]).
    pub fn path(&self, name: &str) -> Option<&str> {
        match name {
            "work" => Some(&self.work),
            "build" => Some(&self.build),
            "downloads" => Some(&self.downloads),
            _ => None,
        }
    }
}

/// One semantic problem: a code and a JSON pointer into the configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    /// The problem's code.
    pub code: &'static str,
    /// A JSON pointer into the configuration.
    pub at: String,
    /// What is wrong, in a sentence.
    pub message: String,
}

impl Problem {
    fn new(code: &'static str, at: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code,
            at: at.into(),
            message: message.into(),
        }
    }

    /// As `details.problems` carries it.
    pub fn to_value(&self) -> Value {
        json!({ "code": self.code, "at": self.at, "message": self.message })
    }
}

/// Whether `host` is a lowercase DNS name a policy may allow: dot-separated labels of letters,
/// digits and `-` (not at a label's ends), at most 63 each and 253 in all, whose last label is not
/// all digits, so no IPv4 address passes, nor `localhost`; no IPv6 address, wildcard or port has
/// the characters.
pub fn is_host_name(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    host.len() <= 253
        && labels.iter().all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
        && labels
            .last()
            .is_some_and(|last| !last.bytes().all(|b| b.is_ascii_digit()) && *last != "localhost")
}

/// Escape a name for a JSON pointer (RFC 6901).
fn pointer(name: &str) -> String {
    name.replace('~', "~0").replace('/', "~1")
}

impl Config {
    /// Read the configuration as Umbel hands it over, defaults applied.
    ///
    /// # Errors
    /// The deserializer's message when the value does not have the schema's shape, which Umbel
    /// has already checked, so only a schema and this type disagreeing reaches it.
    pub fn from_value(value: Value) -> Result<Self, String> {
        let value = if value.is_null() { json!({}) } else { value };
        serde_json::from_value(value).map_err(|error| error.to_string())
    }

    /// The operator's secret patterns, compiled.
    ///
    /// # Errors
    /// The first pattern that is not a regular expression, with the reason.
    pub fn secret_rules(&self) -> Result<Vec<regex::Regex>, (usize, String)> {
        self.secret_patterns
            .iter()
            .enumerate()
            .map(|(index, pattern)| {
                regex::Regex::new(pattern).map_err(|error| (index, error.to_string()))
            })
            .collect()
    }

    /// Every semantic problem, in a stable order: images, repositories, capacity, time to live,
    /// mounts, policies' hosts, then secret patterns.
    pub fn problems(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        for (name, image) in &self.images {
            if image.digest().is_none() {
                problems.push(Problem::new(
                    "IMAGE_NOT_PINNED",
                    format!("/images/{}/reference", pointer(name)),
                    format!(
                        "image `{name}` is `{}`, which is not pinned by digest (<name>@sha256:<64 lowercase hex>)",
                        image.reference
                    ),
                ));
            }
        }
        for (name, repository) in &self.repositories {
            if !self.images.contains_key(&repository.image) {
                problems.push(Problem::new(
                    "IMAGE_UNKNOWN",
                    format!("/repositories/{}/image", pointer(name)),
                    format!(
                        "repository `{name}` names image `{}`, which is not under images",
                        repository.image
                    ),
                ));
            }
            if !self.sizes.contains_key(&repository.size) {
                problems.push(Problem::new(
                    "SIZE_UNKNOWN",
                    format!("/repositories/{}/size", pointer(name)),
                    format!(
                        "repository `{name}` names size `{}`, which is not under sizes",
                        repository.size
                    ),
                ));
            }
        }
        let largest = self
            .sizes
            .iter()
            .max_by(|a, b| a.1.disk_gb.total_cmp(&b.1.disk_gb));
        if let (Some(disk), Some((name, size))) = (self.capacity.disk_gb, largest) {
            let needed = size.disk_gb * f64::from(self.capacity.machines);
            if needed > disk {
                problems.push(Problem::new(
                    "CAPACITY_TOO_SMALL",
                    "/capacity/disk_gb",
                    format!(
                        "{} machine(s) of size `{name}` need {needed} GB, more than capacity.disk_gb ({disk} GB)",
                        self.capacity.machines
                    ),
                ));
            }
        }
        if self.ttl_minutes.default > self.ttl_minutes.max {
            problems.push(Problem::new(
                "TTL_DEFAULT_OVER_MAX",
                "/ttl_minutes/default",
                format!(
                    "ttl_minutes.default ({}) is more than ttl_minutes.max ({})",
                    self.ttl_minutes.default, self.ttl_minutes.max
                ),
            ));
        }
        let mounts = &self.machine.mounts;
        let mut seen: Vec<&str> = Vec::new();
        for name in crate::runtime::MOUNTS {
            let path = mounts.path(name).unwrap_or_default();
            let at = format!("/machine/mounts/{name}");
            // `,` and `=` would add options to the runtime's `--mount type=volume,…,target=`.
            if !path.starts_with('/')
                || path == "/"
                || path.split('/').any(|part| part == "..")
                || path.contains([',', '='])
                || path.chars().any(char::is_control)
            {
                problems.push(Problem::new(
                    "MOUNT_PATH_INVALID",
                    at,
                    format!(
                        "machine.mounts.{name} is `{path}`, which is not an absolute path below `/` without `..`, `,`, `=` or a control character"
                    ),
                ));
            } else if seen.contains(&path) {
                problems.push(Problem::new(
                    "MOUNT_PATH_INVALID",
                    at,
                    format!("machine.mounts.{name} is `{path}`, which another mount uses"),
                ));
            }
            seen.push(path);
        }
        for (name, policy) in &self.policies {
            for (index, host) in policy.hosts.iter().enumerate() {
                if !is_host_name(host) {
                    problems.push(Problem::new(
                        "POLICY_HOST_INVALID",
                        format!("/policies/{}/hosts/{index}", pointer(name)),
                        format!(
                            "policy `{name}` lists `{host}`, which is not a lowercase host name: the proxy allows a host only by its exact name, never an address, a wildcard or a port"
                        ),
                    ));
                }
            }
        }
        for (index, pattern) in self.secret_patterns.iter().enumerate() {
            if let Err(error) = regex::Regex::new(pattern) {
                problems.push(Problem::new(
                    "SECRET_PATTERN_INVALID",
                    format!("/secret_patterns/{index}"),
                    format!("secret_patterns[{index}] is not a regular expression: {error}"),
                ));
            }
        }
        problems
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_policy_names_hosts_and_nothing_else() {
        for good in ["registry.npmjs.org", "pypi.org", "a-b.example"] {
            assert!(is_host_name(good), "{good}");
        }
        for bad in [
            "1.1.1.1",
            "::1",
            "[::1]",
            "*.npmjs.org",
            "pypi.org:443",
            "PyPI.org",
            "pypi.org.",
            "-a.example",
            "",
            "a..b",
            "localhost",
            "x.localhost",
        ] {
            assert!(!is_host_name(bad), "{bad}");
        }
        let config = Config::from_value(json!({
            "policies": { "registries": { "hosts": ["pypi.org", "10.0.0.1", "*.crates.io"] } }
        }))
        .unwrap();
        let found: Vec<(&str, String)> = config
            .problems()
            .into_iter()
            .map(|problem| (problem.code, problem.at))
            .collect();
        assert_eq!(
            found,
            [
                (
                    "POLICY_HOST_INVALID",
                    "/policies/registries/hosts/1".to_owned()
                ),
                (
                    "POLICY_HOST_INVALID",
                    "/policies/registries/hosts/2".to_owned()
                ),
            ]
        );
    }

    fn image(reference: &str) -> Image {
        Image {
            reference: reference.to_owned(),
            toolchain: BTreeMap::new(),
        }
    }

    #[test]
    fn only_a_full_lowercase_sha256_digest_pins_an_image() {
        let hex = "a".repeat(64);
        assert_eq!(
            image(&format!("ghcr.io/x/session@sha256:{hex}")).digest(),
            Some(format!("sha256:{hex}").as_str())
        );
        for bad in [
            "session:latest".to_owned(),
            format!("session@sha256:{}", "a".repeat(63)),
            format!("session@sha256:{}", "A".repeat(64)),
            format!("session@sha512:{hex}"),
            format!("session@sha256:{}g", "a".repeat(63)),
            format!("@sha256:{hex}"),
            format!("  @sha256:{hex}"),
            format!("bad ref@sha256:{hex}"),
            format!("a@b@sha256:{hex}"),
        ] {
            assert_eq!(image(&bad).digest(), None, "{bad}");
        }
    }

    #[test]
    fn a_pointer_escapes_slashes_and_tildes() {
        assert_eq!(pointer("a/b~c"), "a~1b~0c");
    }

    #[test]
    fn a_ttl_default_over_its_max_and_a_bad_mount_path_are_problems() {
        let mut config = Config::default();
        assert!(config.problems().is_empty());
        config.ttl_minutes = Ttl {
            default: 600,
            max: 480,
        };
        config.machine.mounts.build = "relative".to_owned();
        config.machine.mounts.downloads = config.machine.mounts.work.clone();
        let codes: Vec<(&str, String)> = config
            .problems()
            .into_iter()
            .map(|problem| (problem.code, problem.at))
            .collect();
        assert_eq!(
            codes,
            [
                ("TTL_DEFAULT_OVER_MAX", "/ttl_minutes/default".to_owned()),
                ("MOUNT_PATH_INVALID", "/machine/mounts/build".to_owned()),
                ("MOUNT_PATH_INVALID", "/machine/mounts/downloads".to_owned()),
            ]
        );
        config = Config::default();
        config.secret_patterns = vec!["ghp_[A-Za-z0-9]{36}".to_owned(), "(".to_owned()];
        let problems = config.problems();
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].code, "SECRET_PATTERN_INVALID");
        assert_eq!(problems[0].at, "/secret_patterns/1");
        assert_eq!(config.secret_rules().unwrap_err().0, 1);
        for bad in ["/", "/srv/../etc", "/w,readonly", "/w=x"] {
            config = Config::default();
            config.machine.mounts.work = bad.to_owned();
            assert_eq!(config.problems().len(), 1, "{bad}");
        }
    }

    #[test]
    fn capacity_is_checked_against_the_largest_size() {
        let mut config = Config::default();
        config.sizes.insert(
            "small".to_owned(),
            Size {
                cpus: 1.0,
                memory_gb: 1.0,
                disk_gb: 10.0,
            },
        );
        config.sizes.insert(
            "big".to_owned(),
            Size {
                cpus: 1.0,
                memory_gb: 1.0,
                disk_gb: 50.0,
            },
        );
        config.capacity.machines = 2;
        config.capacity.disk_gb = Some(100.0);
        assert!(config.problems().is_empty());
        config.capacity.disk_gb = Some(99.0);
        let problems = config.problems();
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].code, "CAPACITY_TOO_SMALL");
        assert!(
            problems[0].message.contains("size `big`"),
            "{}",
            problems[0].message
        );
    }

    #[test]
    fn a_colima_virtual_machine_is_reached_by_its_profile() {
        let config = Config::from_value(json!({})).unwrap();
        assert_eq!(config.runtime.vm(), None);
        let config = Config::from_value(json!({
            "runtime": { "kind": "docker", "vm": { "kind": "colima" } }
        }))
        .unwrap();
        assert_eq!(
            config.runtime.vm(),
            Some(crate::runtime::Vm::Colima {
                program: "colima".to_owned(),
                profile: "default".to_owned(),
            })
        );
        let config = Config::from_value(json!({
            "runtime": { "vm": { "kind": "colima", "profile": "lane", "command": "/opt/homebrew/bin/colima" } }
        }))
        .unwrap();
        assert_eq!(
            config.runtime.vm(),
            Some(crate::runtime::Vm::Colima {
                program: "/opt/homebrew/bin/colima".to_owned(),
                profile: "lane".to_owned(),
            })
        );
        assert!(Config::from_value(json!({ "runtime": { "vm": { "kind": "lima" } } })).is_err());
    }
}
