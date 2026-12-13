//! AFD Umbel: an empty host for capability plugins over MCP and CLI.
//!
//! The host library arrives step by step, as the
//! [phase 0](https://github.com/lushly-dev/afd/blob/main/endpoints/umbel/docs/phases/0-host-skeleton/spec.md)
//! and [phase 1](https://github.com/lushly-dev/afd/blob/main/endpoints/umbel/docs/phases/1-plugin-contract/spec.md)
//! specifications plan it; `endpoints/umbel/docs/STATUS.md` says what exists.
#![forbid(unsafe_code)]
// AFD's `CommandError` is the error type of the specified signatures (`resolve_space`, the
// middleware); it is 136 bytes and the signatures are not ours to change.
#![allow(clippy::result_large_err)]

pub mod access;
pub mod auth;
pub mod authority;
pub mod doctor;
pub mod events;
pub mod plugins;
pub mod positions;
pub mod principal;
pub mod provenance;
pub mod skills;
pub mod workspace;

#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) mod archive;
pub(crate) mod backends;
mod commands;
mod host;
pub(crate) mod journal;
mod journal_policy;
mod logging;
pub(crate) mod meaning;
mod metrics;
mod middleware;
pub(crate) mod moves;
mod person;
#[cfg(feature = "auth")]
mod shared;
mod store;
mod surfaces;
mod templates;
#[cfg(feature = "auth")]
mod usage;
mod versions;

#[cfg(feature = "testkit")]
pub mod guide_reference;
#[cfg(feature = "testkit")]
pub use moves::record::register_move_pause_hook;
#[cfg(feature = "testkit")]
pub mod testkit;

#[cfg(feature = "store-postgres")]
pub use backends::{
    OrphanedKeyHandle, RotationSchedulerConfig, RotationSchedulerHandle, SchedulerStats,
};
pub use host::{Host, HostBuilder, HostError, RESERVED_VERBS, SPACE_NOT_FOUND};
pub use journal_policy::{
    AHEAD_VERSION, DEFAULT_BUFFER, DISPATCH_ID_MISSING, JOURNAL_UNAVAILABLE, JournalHealth,
    JournalPolicies, JournalPolicy, JournalStorage, UnsettledIntent,
};
pub use plugins::{PLUGIN_PROTOCOL_VERSION, WIT_WORLD};
pub use store::{STORE_GRANTS, codes as store_codes};
pub use surfaces::http::{
    HttpServer, LOOPBACK_CHALLENGE_HEADER, LOOPBACK_CHALLENGE_PROOF_HEADER,
    loopback_challenge_nonce, loopback_challenge_proof, loopback_challenge_verify,
};
pub use versions::{
    ARCHIVE_VERSION, BUNDLE_VERSION, CAPTURE_VERSION, CERTIFICATION_VERSION, CONFIG_VERSION,
    CONFIG_VERSIONS, CURATOR_VERSION, CURSOR_FILE_VERSION, CURSOR_VERSION, CURSOR_VERSIONS,
    DOCUMENT_VERSION, ENVELOPE_VERSIONS, EVENT_VERSION, EVENT_VERSIONS, EVENT_VIEW_VERSION,
    LOCATOR_VERSION, LOCATOR_VERSIONS, MANIFEST_VERSION, MANIFEST_VERSIONS, MEMORY_KEYS_VERSION,
    MEMORY_VERSION, MEMORY_VERSIONS, MOVE_VERSION, NOT_SURFACES, PACK_VERSION, PERSON_VERSION,
    PRINCIPAL_VERSION, PRINCIPAL_VERSIONS, PROPOSAL_VERSION, PROPOSAL_VERSIONS,
    PROTECTED_RESOURCE_VERSION, PROVENANCE_VERSION, RECORD_EVAL_REPORT_VERSION,
    RECORD_PROBES_VERSION, RETIRED_CONFIG_VERSIONS, RETIRED_CURSOR_FILE_VERSIONS,
    RETIRED_CURSOR_VERSIONS, RETIRED_ENVELOPE_VERSIONS, RETIRED_EVENT_VERSIONS,
    RETIRED_LOCATOR_VERSIONS, RETIRED_MANIFEST_VERSIONS, RETIRED_MEMORY_VERSIONS,
    RETIRED_PRINCIPAL_VERSIONS, RETIRED_PROPOSAL_VERSIONS, SCHEMA_SURFACES, STORE_VERSION,
    TASK_VERSION, USAGE_VERSION,
};
pub use workspace::{Config, SpaceId, Workspace};

#[cfg(feature = "cli")]
pub mod cli;
