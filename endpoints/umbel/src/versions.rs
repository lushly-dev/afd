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

/// The principal projection this host writes, version 2 (`schemas/principal.v2.json`, D259):
/// versions 0 and 1 collapsed into it.
pub use crate::principal::PRINCIPAL_VERSION;
/// The provenance envelope this host reads and writes, version 5 (`schemas/provenance-envelope.v5.json`;
/// the phase 7 specification, section 1; D259): versions 0 to 4 collapsed into it, every field
/// present, each older value read as written. The store's `umbel_store::ENVELOPE_VERSION` is the
/// same number.
pub const PROVENANCE_VERSION: u32 = 5;
const _: () = assert!(PROVENANCE_VERSION == umbel_store::ENVELOPE_VERSION);
/// The event this host reads and writes, version 5 (`schemas/event.v5.json`, D259): versions 0
/// to 4 collapsed into it. `umbel workspace migrate` applied D233's read rule as a rewrite: a
/// plugin event of version 3 whose access was exactly `["space"]` is its writer's alone.
pub const EVENT_VERSION: u32 = 5;
/// The cursor this host reads and writes, version 2 (`schemas/cursor.v2.json`, D259): versions 0
/// and 1 collapsed into it, each form kept under a new prefix, so who gets which is unchanged: the
/// plain `v2:<space>:<seq>` (version 0's `v0:`) for the operator and `process` callers, the
/// sealed `v2.<token>` (version 1's `v1.`) for every other hosted caller. A client's old cursor
/// is refused with `INVALID_CURSOR`, not translated (the phase 7 specification, section 1 item
/// 6); the host's own cursor files and event streams are moved by `umbel workspace migrate`.
pub const CURSOR_VERSION: u32 = 2;
/// The store traits, version 5 (phase 7 step 1, D259: one envelope version). `umbel-store` owns
/// the constant.
pub use umbel_store::STORE_TRAITS_VERSION as STORE_VERSION;
/// The document record, version 1 (`schemas/document.v1.json`).
pub const DOCUMENT_VERSION: u32 = 1;
/// The locator, version 3 (`schemas/locator.v3.json`, D259): versions 1 and 2 collapsed into it,
/// each form of `indexVersion` kept, the applied revision as a number for the operator and
/// `process` callers (version 1's) and sealed, `r1.<token>`, for every other hosted caller
/// (version 2's). A locator is on the wire only: nothing stored holds one.
pub const LOCATOR_VERSION: u32 = 3;
/// The proposal record the knowledge plugin reads and writes, version 5 (`schemas/proposal.v5.json`,
/// D259): versions 1 to 4 collapsed into it, nesting envelope version 5. Every field is present;
/// a record migrated from an older version keeps each value as it was written (a version 1
/// decision with no `channel`, a version 1 or 2 decision with no `assurance`).
pub const PROPOSAL_VERSION: u32 = 5;
/// Every proposal record version a deployment holds: version 5 alone.
pub const PROPOSAL_VERSIONS: &[u32] = &[PROPOSAL_VERSION];
/// The memory record this host reads and writes, version 3 (`schemas/memory-record.v3.json`,
/// D259): versions 1 and 2 collapsed into it, with envelope version 5.
pub const MEMORY_VERSION: u32 = 3;
const _: () = assert!(MEMORY_VERSION == umbel_store::memory::MEMORY_RECORD_VERSION);
/// The memory key file, version 1 (`PRAGMA user_version` of `memory.keys`, phase 3 section 5.4).
pub const MEMORY_KEYS_VERSION: u32 = 1;
/// The capture contract, version 1 (`schemas/capture.v1.json`, phase 3 section 10.1).
pub const CAPTURE_VERSION: u32 = 1;
/// The context bundle, version 1 (`schemas/context-bundle.v1.json`, phase 3 section 9.5).
pub const BUNDLE_VERSION: u32 = 1;
/// The curator's records and its run report, version 1 (`schemas/curator-record.v1.json` and
/// `schemas/curator-report.v1.json`, phase 4 sections 2.3 and 7.2).
pub const CURATOR_VERSION: u32 = 1;

// Phase 5 (specification section 2). Each list names the versions of a shape a deployment reads
// side by side, as `workspace-show` reports them; the constants above are the versions this host
// writes. Since phase 7 step 1 (D259) every shape lists one version.

/// Every principal projection version: version 2 alone.
pub const PRINCIPAL_VERSIONS: &[u32] = &[PRINCIPAL_VERSION];
/// The retired principal projection versions (D259): on the wire only, never stored, so nothing
/// migrates them; their schemas stay as the fixtures' references.
pub const RETIRED_PRINCIPAL_VERSIONS: &[u32] = &[0, 1];
/// Every provenance envelope version: version 5 alone.
pub const ENVELOPE_VERSIONS: &[u32] = &[PROVENANCE_VERSION];
/// Every event version: version 5 alone.
pub const EVENT_VERSIONS: &[u32] = &[EVENT_VERSION];
/// Every memory record version: version 3 alone.
pub const MEMORY_VERSIONS: &[u32] = &[MEMORY_VERSION];
/// The retired provenance envelope versions `umbel workspace migrate` reads (D259).
pub const RETIRED_ENVELOPE_VERSIONS: &[u32] = &[0, 1, 2, 3, 4];
/// The retired event versions `umbel workspace migrate` reads (D259).
pub const RETIRED_EVENT_VERSIONS: &[u32] = &[0, 1, 2, 3, 4];
/// The retired proposal versions `umbel workspace migrate` reads (D259).
pub const RETIRED_PROPOSAL_VERSIONS: &[u32] = &[1, 2, 3, 4];
/// The retired memory record versions (D259): a memory record's version follows its envelope's,
/// so `umbel workspace migrate` moves them by rewriting the envelope.
pub const RETIRED_MEMORY_VERSIONS: &[u32] = &[1, 2];
/// Every cursor string version: version 2 alone.
pub const CURSOR_VERSIONS: &[u32] = &[CURSOR_VERSION];
/// The retired cursor versions (D259): `v0:<space>:<seq>` and `v1.<token>`. The migrator,
/// `umbel workspace migrate`, moves version 0 in the host's cursor files and event streams; a
/// client's is refused.
pub const RETIRED_CURSOR_VERSIONS: &[u32] = &[0, 1];
/// Every locator version: version 3 alone.
pub const LOCATOR_VERSIONS: &[u32] = &[LOCATOR_VERSION];
/// The retired locator versions (D259): on the wire only, never stored.
pub const RETIRED_LOCATOR_VERSIONS: &[u32] = &[1, 2];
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

/// The cursor file a stream's reader position is kept in, version 1 (`schemas/cursor-file.v1.json`;
/// D234, D259): holds cursor version 2's plain form. Version 0 shipped in the preview holding
/// cursor version 0, and `umbel workspace migrate` moves version 0 files to version 1.
pub const CURSOR_FILE_VERSION: u32 = 1;
/// The retired cursor file versions `umbel workspace migrate` reads (D234, D259).
pub const RETIRED_CURSOR_FILE_VERSIONS: &[u32] = &[0];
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

/// Why a retired envelope, event, proposal or memory record version's schema file stays in
/// `schemas/` (phase 7 specification section 1; D259).
const RETIRED_DATA: &str = "retired by the collapse (D259): an input of umbel workspace migrate, which the host no longer reads";

/// Why a retired cursor version's schema file stays in `schemas/` (phase 7 specification section 1
/// item 6; D259).
const RETIRED_CURSOR: &str = "retired by the collapse (D259): version 0 is an input of umbel workspace migrate in the host's own files, and a client's cursor of either version is refused with INVALID_CURSOR";

/// Why a retired principal or locator version's schema file stays in `schemas/` (D259).
const RETIRED_WIRE: &str = "retired by the collapse (D259): on the wire only, never stored, so nothing migrates it; the fixtures validate against it";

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
    ("provenance-envelope.v0.json", RETIRED_DATA),
    ("provenance-envelope.v1.json", RETIRED_DATA),
    ("provenance-envelope.v2.json", RETIRED_DATA),
    ("provenance-envelope.v3.json", RETIRED_DATA),
    ("provenance-envelope.v4.json", RETIRED_DATA),
    ("event.v0.json", RETIRED_DATA),
    ("event.v1.json", RETIRED_DATA),
    ("event.v2.json", RETIRED_DATA),
    ("event.v3.json", RETIRED_DATA),
    ("event.v4.json", RETIRED_DATA),
    ("proposal.v1.json", RETIRED_DATA),
    ("proposal.v2.json", RETIRED_DATA),
    ("proposal.v3.json", RETIRED_DATA),
    ("proposal.v4.json", RETIRED_DATA),
    ("memory-record.v1.json", RETIRED_DATA),
    ("memory-record.v2.json", RETIRED_DATA),
    ("cursor.v0.json", RETIRED_CURSOR),
    ("cursor.v1.json", RETIRED_CURSOR),
    ("cursor-file.v0.json", RETIRED_DATA),
    ("principal.v0.json", RETIRED_WIRE),
    ("principal.v1.json", RETIRED_WIRE),
    ("locator.v1.json", RETIRED_WIRE),
    ("locator.v2.json", RETIRED_WIRE),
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
