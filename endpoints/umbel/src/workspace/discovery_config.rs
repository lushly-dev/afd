//! `[discovery]` workspace configuration (phase 7 specification, sections 4.2 and 4.3; D267).
//!
//! Opt-in public discovery documents served only in `auth.mode = "oauth"`:
//! - `discovery.server_card`: serves the SEP-2127 MCP Server Card at `<http.path>/server-card`.
//! - `discovery.catalog`: serves `/.well-known/ai-catalog.json` pointing at the Server Card;
//!   requires `discovery.server_card = true`.

use toml::{Table, Value};

use super::config::{KeyScan, Reader};
use super::error::WorkspaceError;
use super::hosted::AuthMode;

/// Keys of `[discovery]`.
const DISCOVERY_KEYS: &[&str] = &["server_card", "catalog"];

/// `[discovery]` in `umbel.toml` (version 10, D267).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct DiscoveryConfig {
    /// Whether the `oauth` HTTP surface serves `<http.path>/server-card` (SEP-2127).
    /// Default `false`. Refused at load in `auth.mode = "none"` and `"gateway"`.
    pub server_card: bool,
    /// Whether the `oauth` HTTP surface serves `/.well-known/ai-catalog.json` pointing at the
    /// Server Card. Default `false`. Requires `server_card = true` (and `auth.mode = "oauth"`).
    pub catalog: bool,
}

/// Drop `[discovery]` from `scan.unknown` in version 10 and record any unknown keys inside it.
pub(super) fn known(table: &Table, version: u32, mut scan: KeyScan) -> KeyScan {
    if version < 10 {
        return scan;
    }
    scan.unknown.retain(|key| key != "discovery");
    if let Some(Value::Table(discovery)) = table.get("discovery") {
        for key in discovery.keys() {
            if !DISCOVERY_KEYS.contains(&key.as_str()) {
                scan.unknown.push(format!("discovery.{key}"));
            }
        }
    }
    scan
}

/// Parse and validate `[discovery]` from `table` (defaulting to both `false` when absent or
/// before version 10).
///
/// # Errors
/// `WORKSPACE_CONFIG_INVALID` when `server_card` or `catalog` is enabled outside
/// `auth.mode = "oauth"` (naming the mode), or when `catalog = true` without
/// `server_card = true`.
pub(super) fn parse(
    table: Option<&Table>,
    version: u32,
    mode: AuthMode,
) -> Result<DiscoveryConfig, WorkspaceError> {
    if version < 10 {
        return Ok(DiscoveryConfig::default());
    }
    let reader = Reader::new(table, "discovery");
    let server_card = reader.boolean("server_card")?.unwrap_or(false);
    let catalog = reader.boolean("catalog")?.unwrap_or(false);
    if server_card && mode != AuthMode::Oauth {
        return Err(WorkspaceError::config_invalid(
            "discovery.server_card",
            format!(
                "is only allowed when auth.mode = \"oauth\" (auth.mode is \"{}\")",
                mode.as_str()
            ),
        ));
    }
    if catalog && mode != AuthMode::Oauth {
        return Err(WorkspaceError::config_invalid(
            "discovery.catalog",
            format!(
                "is only allowed when auth.mode = \"oauth\" (auth.mode is \"{}\")",
                mode.as_str()
            ),
        ));
    }
    if catalog && !server_card {
        return Err(WorkspaceError::config_invalid(
            "discovery.catalog",
            "requires discovery.server_card = true",
        ));
    }
    Ok(DiscoveryConfig {
        server_card,
        catalog,
    })
}
