//! `[skills]` workspace configuration (phase 7 specification, section 6.1; D254).

use toml::{Table, Value};

use super::config::{KeyScan, Reader};
use super::error::WorkspaceError;

/// Keys of `[skills]`.
const SKILLS_KEYS: &[&str] = &["host"];

/// `[skills]` in `umbel.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct SkillsConfig {
    /// Whether the host serves its own built-in skills (`setup-umbel`, `build-umbel-plugins`).
    /// Default `true`. Turning this off hides host skills; plugins' skills are unaffected.
    pub host: bool,
}

impl Default for SkillsConfig {
    fn default() -> Self {
        Self { host: true }
    }
}

/// Drop `[skills]` from `scan.unknown` in version 10 and record any unknown keys inside `[skills]`.
pub(super) fn known(table: &Table, version: u32, mut scan: KeyScan) -> KeyScan {
    if version < 10 {
        return scan;
    }
    scan.unknown.retain(|key| key != "skills");
    if let Some(Value::Table(skills)) = table.get("skills") {
        for key in skills.keys() {
            if !SKILLS_KEYS.contains(&key.as_str()) {
                scan.unknown.push(format!("skills.{key}"));
            }
        }
    }
    scan
}

/// Parse `[skills]` from `table` (defaulting to `host = true` when absent or before version 10).
pub(super) fn parse(table: Option<&Table>, version: u32) -> Result<SkillsConfig, WorkspaceError> {
    if version < 10 {
        return Ok(SkillsConfig::default());
    }
    let reader = Reader::new(table, "skills");
    Ok(SkillsConfig {
        host: reader.boolean("host")?.unwrap_or(true),
    })
}
