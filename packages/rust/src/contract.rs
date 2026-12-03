//! AFD contract advertisement (`_meta["dev.afd/contract"]`, `spec/tool-strategies.md#contract-advertisement`, #1927).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The `_meta` key carrying the server's contract advertisement on `server/discover` and `initialize`.
pub const CONTRACT_META_KEY: &str = "dev.afd/contract";

/// Constant table of profiles Rust implements in full (every non-`na` capability in
/// `spec/capabilities/rust.json` is `yes`), mapped to each profile's version in
/// `spec/registry.json`. Checked by `tests/contract_advertisement_vectors.rs`.
pub const RUST_SUPPORTED_PROFILES: &[(&str, &str)] = &[
    ("app-calls", "1.0"),
    ("approvals", "1.0"),
    ("authorization", "1.0"),
    ("confirmations", "1.0"),
    ("contexts", "1.0"),
    ("http", "1.0"),
    ("idempotency", "1.0"),
    ("output-budgets", "1.0"),
    ("resources-and-skills", "1.0"),
    ("streaming", "1.0"),
    ("tasks", "1.1"),
];

/// The `tasks` version a server advertises when it serves tasks with
/// `TaskOptions::with_allow_input(false)`: it never asks a person in a task, so it meets 1.0 but
/// not 1.1 (`spec/tasks.md`, "Asking a person in a task"). A minor only adds, so a 1.0 claim
/// stays true.
#[cfg(feature = "server")]
pub(crate) const TASKS_WITHOUT_INPUT_VERSION: &str = "1.0";

/// Look up the version of a profile supported in full by Rust.
pub fn supported_profile_version(id: &str) -> Option<&'static str> {
    RUST_SUPPORTED_PROFILES
        .iter()
        .find(|(profile_id, _)| *profile_id == id)
        .map(|(_, version)| *version)
}

/// One advertised profile entry inside `_meta["dev.afd/contract"].profiles`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerContractProfile {
    /// Profile version string from `spec/registry.json`.
    pub version: String,
}

/// The parsed or wire-ready AFD contract advertised by a server on `server/discover` or `initialize`.
///
/// `BTreeMap` guarantees ascending UTF-8 / Unicode code-point key order when serialized.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerContract {
    /// Core contract version string (matches `spec/VERSION` and [`crate::CONTRACT_VERSION`]).
    pub version: String,
    /// Active profiles keyed by profile id in ascending code-point order.
    pub profiles: BTreeMap<String, ServerContractProfile>,
}

/// Build a wire-ready [`ServerContract`] with profile keys sorted in ascending code-point order.
pub fn build_server_contract<'a>(
    profiles: impl IntoIterator<Item = (&'a str, &'a str)>,
    version: impl Into<String>,
) -> ServerContract {
    let mut sorted = BTreeMap::new();
    for (id, ver) in profiles {
        if !ver.is_empty() {
            sorted.insert(
                id.to_owned(),
                ServerContractProfile {
                    version: ver.to_owned(),
                },
            );
        }
    }
    ServerContract {
        version: version.into(),
        profiles: sorted,
    }
}

/// Leniently parse `_meta["dev.afd/contract"]` from an MCP handshake `_meta` JSON value
/// (`spec/tool-strategies.md#contract-advertisement`, rules 3 and 4).
///
/// Returns `None` when the key is absent or the whole value is malformed; drops malformed
/// individual profile entries while keeping valid and unrecognized profiles.
pub fn parse_server_contract(meta: Option<&Value>) -> Option<ServerContract> {
    let meta_obj = meta?.as_object()?;
    let raw = meta_obj.get(CONTRACT_META_KEY)?.as_object()?;
    let version = raw.get("version")?.as_str()?;
    if version.is_empty() {
        return None;
    }
    let raw_profiles = raw.get("profiles")?.as_object()?;

    let mut profiles = BTreeMap::new();
    for (id, entry) in raw_profiles {
        let Some(entry_obj) = entry.as_object() else {
            continue;
        };
        let Some(entry_version) = entry_obj.get("version").and_then(Value::as_str) else {
            continue;
        };
        if entry_version.is_empty() {
            continue;
        }
        profiles.insert(
            id.clone(),
            ServerContractProfile {
                version: entry_version.to_owned(),
            },
        );
    }

    Some(ServerContract {
        version: version.to_owned(),
        profiles,
    })
}
