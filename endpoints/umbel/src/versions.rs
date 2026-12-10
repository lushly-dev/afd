//! The version of each versioned shape this crate writes (specification section 7), and the one
//! index of every schema-versioned shape the host reads and writes (D213). The configuration and
//! manifest constants are defined beside their parsers and re-exported here; [`SCHEMA_SURFACES`]
//! names every shape and the versions read, and `architecture.json`'s schema-version surfaces for
//! the `endpoints/umbel/Cargo.toml` unit are generated from it (`versions/tests.rs`;
//! `UMBEL_UPDATE_SURFACES=1 cargo test -p umbel --lib versions::` rewrites them).

/// The plugin manifest this host reads and writes, the retired versions `plugin manifest-upgrade`
/// reads, and the pack manifest version.
pub use crate::plugins::{
    MANIFEST_VERSION, MANIFEST_VERSIONS, PACK_VERSION, RETIRED_MANIFEST_VERSIONS,
};
/// The workspace configuration this host reads and writes, and the retired versions
/// `workspace-migrate` reads.
pub use crate::workspace::{CONFIG_VERSION, CONFIG_VERSIONS, RETIRED_CONFIG_VERSIONS};

/// The principal projection, version 0.
pub use crate::principal::PRINCIPAL_VERSION;
/// The provenance envelope this host writes, version 3 (phase 5 section 2.4, from step 5): the
/// writing principal's `delegationChain`, and a confirmation's `assurance`. It reads versions 0
/// to 2 in events and stored rows already written.
pub const PROVENANCE_VERSION: u32 = 3;
/// An event this host writes, version 4 (#3415): event version 3 from a host that sets a
/// records-lane plugin's event access from the records its call wrote (#3296). It reads version 0
/// to 3 lines as written, a plugin event of version 3 with access `["space"]` as its
/// writer's alone ([`crate::events::access_of`]).
pub const EVENT_VERSION: u32 = 4;
/// A cursor, version 0 (`v0:<space>:<seq>`).
pub const CURSOR_VERSION: u32 = 0;
/// The store traits, version 4 (phase 6 step 2, D133 amended under D170). `umbel-store` owns
/// the constant.
pub use umbel_store::STORE_TRAITS_VERSION as STORE_VERSION;
/// The document record, version 1 (`schemas/document.v1.json`).
pub const DOCUMENT_VERSION: u32 = 1;
/// The locator, version 1 (`schemas/locator.v1.json`).
pub const LOCATOR_VERSION: u32 = 1;
/// The proposal record version the knowledge plugin writes, 4 (`schemas/proposal.v4.json`, the auth
/// profiles specification section 12, #3953): version 3 with a decision over MCP that may record a
/// `declared` login and its evidence, the envelope still version 3. Version 3
/// (`schemas/proposal.v3.json`, phase 5 sections 2.4 and 7.3, from step 6) was version 2 with
/// envelope version 3 and a decision that records how its person was proven. A version 1 to 3
/// record stays in its own version.
pub const PROPOSAL_VERSION: u32 = 4;
/// Every proposal record version a deployment holds, read side by side (phase 5 section 2).
pub const PROPOSAL_VERSIONS: &[u32] = &[1, 2, 3, 4];
/// The memory record this host writes, version 2 (`schemas/memory-record.v2.json`, phase 5
/// section 2.4, from step 5): version 1 with envelope version 3. A version written before stays
/// version 1.
pub const MEMORY_VERSION: u32 = 2;
/// The memory key file, version 1 (`PRAGMA user_version` of `memory.keys`, phase 3 section 5.4).
pub const MEMORY_KEYS_VERSION: u32 = 1;
/// The capture contract, version 1 (`schemas/capture.v1.json`, phase 3 section 10.1).
pub const CAPTURE_VERSION: u32 = 1;
/// The context bundle, version 1 (`schemas/context-bundle.v1.json`, phase 3 section 9.5).
pub const BUNDLE_VERSION: u32 = 1;
/// The curator's records and its run report, version 1 (`schemas/curator-record.v1.json` and
/// `schemas/curator-report.v1.json`, phase 4 sections 2.3 and 7.2).
pub const CURATOR_VERSION: u32 = 1;

// Phase 5 (specification section 2). Each list names the versions of a shape a phase 5 deployment
// reads side by side, as `workspace-show` reports them; the constants above are the versions this
// host writes (the principal from step 2a, the envelope, event and memory record from step 5, the
// proposal from step 6, cursors and locators from step 7).

/// Every principal projection version (`schemas/principal.v0.json`, `principal.v1.json`).
pub const PRINCIPAL_VERSIONS: &[u32] = &[0, 1];
/// Every provenance envelope version (`schemas/provenance-envelope.v0.json` to `.v4.json`). Version
/// 4 is version 3 with the `local` or `declared` assurance, written only for an envelope that
/// carries one (the Ideas host-review specification, section 6.4; the auth profiles specification,
/// section 6.3, D237).
pub const ENVELOPE_VERSIONS: &[u32] = &[0, 1, 2, 3, 4];
/// Every event version (`schemas/event.v0.json` to `event.v4.json`).
pub const EVENT_VERSIONS: &[u32] = &[0, 1, 2, 3, 4];
/// Every memory record version (`schemas/memory-record.v1.json`, `memory-record.v2.json`).
pub const MEMORY_VERSIONS: &[u32] = &[1, 2];
/// Every cursor string version (`schemas/cursor.v0.json`, `cursor.v1.json`, phase 5 section 9.3).
pub const CURSOR_VERSIONS: &[u32] = &[0, 1];
/// Every locator version (`schemas/locator.v1.json`, `locator.v2.json`, phase 5 section 9.3).
pub const LOCATOR_VERSIONS: &[u32] = &[1, 2];
/// The task record, version 2 (`schemas/task-record.v2.json`, phase 5 section 12.2, D231):
/// version 1 with what asking a person in a task keeps, a gated task's validated input among it.
/// The task store moves version 1's rows into version 2 at open (`tasks4`) and serves version 2
/// alone.
pub const TASK_VERSION: u32 = 2;
/// The usage event, version 1 (`schemas/usage-event.v1.json`, phase 5 section 12.1).
pub const USAGE_VERSION: u32 = 1;
/// The person decision, version 2 (`schemas/person-decision.v2.json`, the Ideas host-review
/// specification, section 3): version 1 (phase 5 section 7.2) with the pages the person was shown
/// and the items they pulled out, and the level `local`.
pub const PERSON_VERSION: u32 = 2;

/// The cursor file a stream's reader position is kept in, version 0 (`schemas/cursor-file.v0.json`):
/// versioned apart from the cursor string it holds.
pub const CURSOR_FILE_VERSION: u32 = 0;
/// An event as a caller whose positions are sealed sees it, version 1 (`schemas/event-view.v1.json`).
pub const EVENT_VIEW_VERSION: u32 = 1;
/// The protected resource metadata the hosted surface serves, version 1
/// (`schemas/protected-resource.v1.json`, phase 5).
pub const PROTECTED_RESOURCE_VERSION: u32 = 1;
/// A record lane's probes file, version 1 (`schemas/record-probes.v1.json`).
pub const RECORD_PROBES_VERSION: u32 = 1;
/// A record lane's eval report, version 1 (`schemas/record-eval-report.v1.json`).
pub const RECORD_EVAL_REPORT_VERSION: u32 = 1;
/// A `store-backup` directory's manifest, version 1 (`schemas/store-backup.v1.json`), which
/// `store-restore` reads (D214).
pub(crate) const STORE_BACKUP_VERSION: u32 = 1;
/// A `workspace-backup` directory's manifest, version 1 (`schemas/workspace-backup.v1.json`), which
/// `workspace-restore` reads (D214).
pub(crate) const WORKSPACE_BACKUP_VERSION: u32 = 1;

// Phase 6 (specification section 2, step 1): shapes added before anything writes them.

/// A space archive's manifest and its item lines, version 1 (`schemas/space-archive.v1.json`,
/// `schemas/archive-item.v1.json`, phase 6 sections 2.2 and 6.1, D143).
pub const ARCHIVE_VERSION: u32 = 1;
/// The move record, version 1 (`schemas/store-move.v1.json`, phase 6 sections 2.3 and 6.3, D144).
pub const MOVE_VERSION: u32 = 1;
/// The certification report, version 1 (`schemas/certification.v1.json`, phase 6 sections 2.4
/// and 3.4, D134, D141).
pub const CERTIFICATION_VERSION: u32 = 1;

/// Every schema-versioned shape the host reads or writes, as the stem of its schema files
/// (`schemas/<stem>.v<version>.json`) and the versions a deployment reads side by side. Each
/// pair gives `architecture.json` one surface per version, `<stem>-<version>` (D213). A new
/// shape or version is added here, then the surfaces regenerated.
pub const SCHEMA_SURFACES: &[(&str, &[u32])] = &[
    ("workspace-config", CONFIG_VERSIONS),
    ("plugin-manifest", MANIFEST_VERSIONS),
    ("pack-manifest", &[PACK_VERSION]),
    ("principal", PRINCIPAL_VERSIONS),
    ("provenance-envelope", ENVELOPE_VERSIONS),
    ("event", EVENT_VERSIONS),
    ("cursor", CURSOR_VERSIONS),
    ("document", &[DOCUMENT_VERSION]),
    ("locator", LOCATOR_VERSIONS),
    ("proposal", PROPOSAL_VERSIONS),
    ("memory-record", MEMORY_VERSIONS),
    ("capture", &[CAPTURE_VERSION]),
    ("context-bundle", &[BUNDLE_VERSION]),
    ("curator-record", &[CURATOR_VERSION]),
    ("curator-report", &[CURATOR_VERSION]),
    ("task-record", &[TASK_VERSION]),
    ("usage-event", &[USAGE_VERSION]),
    ("person-decision", &[PERSON_VERSION]),
    ("cursor-file", &[CURSOR_FILE_VERSION]),
    ("event-view", &[EVENT_VIEW_VERSION]),
    ("protected-resource", &[PROTECTED_RESOURCE_VERSION]),
    ("record-probes", &[RECORD_PROBES_VERSION]),
    ("record-eval-report", &[RECORD_EVAL_REPORT_VERSION]),
    ("store-backup", &[STORE_BACKUP_VERSION]),
    ("workspace-backup", &[WORKSPACE_BACKUP_VERSION]),
    ("space-archive", &[ARCHIVE_VERSION]),
    ("archive-item", &[ARCHIVE_VERSION]),
    ("store-move", &[MOVE_VERSION]),
    ("certification", &[CERTIFICATION_VERSION]),
];

/// Why a retired configuration or manifest version's schema file stays in `schemas/` (phase 7
/// specification section 1; D259).
const RETIRED: &str = "retired by the collapse (D259): an input of umbel workspace migrate or plugin manifest-upgrade, which the host no longer reads";

/// Schema files in `schemas/` that are not the host's surfaces, with the reason. Every other file
/// there is a version [`SCHEMA_SURFACES`] lists, or the `versions::` tests fail.
pub const NOT_SURFACES: &[(&str, &str)] = &[
    ("workspace-config.v1.json", RETIRED),
    ("workspace-config.v2.json", RETIRED),
    ("workspace-config.v3.json", RETIRED),
    ("workspace-config.v4.json", RETIRED),
    ("workspace-config.v5.json", RETIRED),
    ("workspace-config.v6.json", RETIRED),
    ("workspace-config.v7.json", RETIRED),
    ("workspace-config.v8.json", RETIRED),
    ("workspace-config.v9.json", RETIRED),
    ("plugin-manifest.v1.json", RETIRED),
    ("plugin-manifest.v2.json", RETIRED),
    ("plugin-manifest.v3.json", RETIRED),
    ("plugin-manifest.v4.json", RETIRED),
    ("plugin-manifest.v5.json", RETIRED),
    ("plugin-manifest.v6.json", RETIRED),
    ("plugin-manifest.v7.json", RETIRED),
    ("plugin-manifest.v8.json", RETIRED),
    (
        "person-decision.v1.json",
        "superseded by version 2; the person store migrates its rows at open and serves version 2 alone",
    ),
    (
        "task-record.v1.json",
        "superseded by version 2; the task store moves its rows at open and serves version 2 alone",
    ),
    (
        "eval-queries.v1.json",
        "the knowledge plugin's eval input, not the host's",
    ),
    (
        "eval-report.v1.json",
        "the knowledge plugin's eval report, not the host's",
    ),
];

#[cfg(test)]
mod tests;
