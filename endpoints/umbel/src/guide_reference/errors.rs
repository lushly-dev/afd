//! Generated `docs/guides/reference/errors.md` from the host's error-code constants
//! (phase 7 specification, section 7.4).

use std::fmt::Write as _;

use crate::access::SPACE_NOT_READABLE;
use crate::auth::PERSON_VERIFICATION_UNAVAILABLE;
#[cfg(feature = "cli")]
use crate::cli::{CONFIRMATION_PREVIEW_FAILED, INPUT_TOO_LARGE};
use crate::commands::PERSON_PAGE_BIND_FAILED;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
use crate::commands::STORE_COLLECTION_NOT_OWN;
use crate::events::INVALID_CURSOR;
use crate::host::SPACE_NOT_FOUND;
use crate::journal_policy::{DISPATCH_ID_MISSING, JOURNAL_UNAVAILABLE};
use crate::middleware::LANE_SPACES_REFUSED;
use crate::person::{PERSON_DECISION_EXPIRED, PERSON_VERIFICATION_INSUFFICIENT};
#[cfg(feature = "auth")]
use crate::plugins::TASK_SPACE_UNREADABLE;
use crate::plugins::codes as plugin_codes;
#[cfg(feature = "auth")]
use crate::shared::{
    codes::WORKSPACE_SHARED_TIMEOUT,
    tasks::{TASK_LOST, TASK_SPACES_UNSUPPORTED},
};
use crate::store::{codes as store_codes, records as record_codes};
use crate::workspace::codes as workspace_codes;

#[cfg(not(feature = "cli"))]
const INPUT_TOO_LARGE: &str = "INPUT_TOO_LARGE";
#[cfg(not(feature = "cli"))]
const CONFIRMATION_PREVIEW_FAILED: &str = "CONFIRMATION_PREVIEW_FAILED";
#[cfg(not(feature = "auth"))]
const WORKSPACE_SHARED_TIMEOUT: &str = "WORKSPACE_SHARED_TIMEOUT";
#[cfg(not(feature = "auth"))]
const TASK_LOST: &str = "TASK_LOST";
#[cfg(not(feature = "auth"))]
const TASK_SPACES_UNSUPPORTED: &str = "TASK_SPACES_UNSUPPORTED";
#[cfg(not(feature = "auth"))]
const TASK_SPACE_UNREADABLE: &str = "TASK_SPACE_UNREADABLE";
#[cfg(not(any(feature = "store-embedded", feature = "store-postgres")))]
const STORE_COLLECTION_NOT_OWN: &str = "STORE_COLLECTION_NOT_OWN";

struct ErrorRow {
    code: &'static str,
    retryable: bool,
    when: &'static str,
    suggestion: &'static str,
}

struct ErrorSection {
    title: &'static str,
    rows: &'static [ErrorRow],
}

const SECTIONS: &[ErrorSection] = &[
    ErrorSection {
        title: "Workspace and server",
        rows: &[
            ErrorRow {
                code: workspace_codes::WORKSPACE_NOT_FOUND,
                retryable: false,
                when: "No `umbel.toml` was found via `--workspace`, `UMBEL_WORKSPACE`, or upward search.",
                suggestion: "Pass `--workspace <dir>`, set `UMBEL_WORKSPACE`, or run `umbel-first-party init`.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_CONFIG_INVALID,
                retryable: false,
                when: "`umbel.toml` fails schema or semantic validation (including key rules and command registration).",
                suggestion: "Fix the named key in `umbel.toml` (`details.key` names it) and re-run `workspace doctor`.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_CONFIG_UNSUPPORTED,
                retryable: false,
                when: "`config_version` is not supported or migrated by this binary.",
                suggestion: "Upgrade Umbel or migrate the workspace to the supported configuration version.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_MIGRATION_REQUIRED,
                retryable: false,
                when: "The workspace holds a retired configuration, store, journal, or event shape.",
                suggestion: workspace_codes::MIGRATE_SUGGESTION,
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_VERSION_UNKNOWN,
                retryable: false,
                when: "`workspace migrate` encountered an unrecognized or newer shape version and changed nothing.",
                suggestion: "Upgrade to the Umbel version that wrote the workspace before migrating.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_STATE_UNWRITABLE,
                retryable: false,
                when: "`state/` or a state file cannot be created or written.",
                suggestion: "Check directory permissions and free disk space under `state/`.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_KEY_INVALID,
                retryable: false,
                when: "A key file under `state/keys/` is shorter than 32 bytes or malformed.",
                suggestion: "Restore the key file from backup or re-initialize the key before serving.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_LOCK_TIMEOUT,
                retryable: true,
                when: "The workspace lock was not acquired within `journal.lock_timeout_ms`.",
                suggestion: "Retry once the contending writer finishes, or raise `journal.lock_timeout_ms`.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_UNHEALTHY,
                retryable: false,
                when: "`workspace doctor` reported one or more failed health checks.",
                suggestion: "Inspect each failed check's suggestion in the doctor report and resolve it.",
            },
            ErrorRow {
                code: workspace_codes::SERVER_START_FAILED,
                retryable: false,
                when: "`serve` could not bind its listener address or open stdio.",
                suggestion: "Choose a free address with `--bind` or stop the process already holding the port.",
            },
            ErrorRow {
                code: workspace_codes::WORKSPACE_NOT_EMPTY,
                retryable: false,
                when: "`serve --stdio --init-if-empty` found a directory with files and no `umbel.toml`.",
                suggestion: "Point `--workspace` at an empty directory or an initialized workspace.",
            },
            ErrorRow {
                code: workspace_codes::ALREADY_EXISTS,
                retryable: false,
                when: "`init` targeted a directory that already holds `umbel.toml`, or `skill export` would overwrite differing files without `force=true`.",
                suggestion: "Use another directory, or pass `force=true` when intentionally overwriting exported skills.",
            },
            ErrorRow {
                code: INPUT_TOO_LARGE,
                retryable: false,
                when: "CLI JSON input piped on stdin (`@-`) exceeded the stdin size cap.",
                suggestion: "Pass a smaller JSON input payload.",
            },
            ErrorRow {
                code: CONFIRMATION_PREVIEW_FAILED,
                retryable: false,
                when: "A `confirm = \"require-human\"` command's `confirm_preview` inspect command failed before prompting.",
                suggestion: "Verify the target object is readable and valid, then re-run the command at a terminal.",
            },
            ErrorRow {
                code: WORKSPACE_SHARED_TIMEOUT,
                retryable: true,
                when: "A shared-state store (`limits`, `nonces`, `person`, or `tasks`) stayed locked past `store.lock_timeout_ms`.",
                suggestion: "Retry after contending requests complete, or raise `store.lock_timeout_ms`.",
            },
        ],
    },
    ErrorSection {
        title: "Plugins, packs and skills",
        rows: &[
            ErrorRow {
                code: plugin_codes::PLUGIN_NOT_FOUND,
                retryable: false,
                when: "A configured plugin source directory, compiled id, or binary cannot be resolved.",
                suggestion: "Check `[plugins.<id>] source` or place the plugin under `<workspace>/plugins/<id>/`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_MANIFEST_INVALID,
                retryable: false,
                when: "`umbel-plugin.toml` violates schema, domain, command, or file-path rules.",
                suggestion: "Run `plugin check path=<dir>` and fix the named manifest key.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_PROTOCOL_UNSUPPORTED,
                retryable: false,
                when: "The manifest's `protocol` or component WIT major version is unsupported.",
                suggestion: "Target protocol 1 (`umbel:plugin/plugin@1.1.0`) or upgrade Umbel.",
            },
            ErrorRow {
                code: plugin_codes::MANIFEST_VERSION_RETIRED,
                retryable: false,
                when: "`umbel-plugin.toml` declares a retired manifest version (1 to 8).",
                suggestion: "Run `umbel-first-party plugin manifest-upgrade path=<dir> write=true`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_KIND_UNAVAILABLE,
                retryable: false,
                when: "The binary was built without the loader needed for `plugin.kind` (`component` or `mounted`).",
                suggestion: "Use `umbel-first-party` or rebuild the host binary with the required loader feature.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_MOUNT_UNSANDBOXED,
                retryable: false,
                when: "A stdio mounted server was configured in hosted mode (`auth.mode = \"oauth\"` or `\"gateway\"`).",
                suggestion: "Use a Streamable HTTP mount (`transport = \"http\"`) or a sandboxed WebAssembly component in hosted deployments.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_CONFIG_INVALID,
                retryable: false,
                when: "An instance's `[plugins.<id>.config]` fails the plugin's config schema or kind rules.",
                suggestion: "Fix the offending key under `[plugins.<id>.config]` in `umbel.toml`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_GRANT_UNAVAILABLE,
                retryable: false,
                when: "A plugin declares a reserved grant (`http`, `secrets`), an unknown grant, or a store grant on a non-compiled plugin.",
                suggestion: "Remove the unavailable grant or build the plugin as `kind = \"compiled\"` for store grants.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_GRANT_DENIED,
                retryable: false,
                when: "A required grant is in `deny` or lacks a required `[plugins.<id>.grants.<grant>] allow` list.",
                suggestion: "Add `[plugins.<id>.grants.<grant>] allow = [...]` in `umbel.toml` or remove the grant from `deny`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_IMPORT_DENIED,
                retryable: false,
                when: "A WebAssembly component imports a WIT interface its manifest has no grant for.",
                suggestion: "Declare the missing grant in `[[grants]]` (with a `reason`) or stop importing it.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_CONFLICT,
                retryable: false,
                when: "Two plugins (or a plugin and the host) claim the same command, domain, or skill name.",
                suggestion: "Rename the conflicting domain/skill or disable one of the conflicting instances.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_LOAD_FAILED,
                retryable: false,
                when: "Compiling a component, linking a plugin, or connecting to a mounted server failed.",
                suggestion: "Run `plugin check path=<dir>` (with `spawn=true` for mounts) to inspect the boot failure.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_NOT_ENABLED,
                retryable: false,
                when: "A command was called against a space where its plugin instance is not enabled.",
                suggestion: "Call the command in an enabled space or add the space to the instance's `spaces` list.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_TRAPPED,
                retryable: false,
                when: "A WebAssembly component trapped (panic or unreachable instruction) during execution.",
                suggestion: "Inspect the component's tests (`cargo test`) and fix the trap condition.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_LIMIT_EXCEEDED,
                retryable: false,
                when: "A component exhausted its per-call fuel, memory, or wall-clock limit (`details.limit`).",
                suggestion: "Reduce per-call work or raise the instance's component limit in `umbel.toml`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_RESULT_INVALID,
                retryable: false,
                when: "A component returned JSON that is not a valid AFD `CommandResult`.",
                suggestion: "Return `Outcome::ok(...)` or `Outcome::err(...)` via `umbel-sdk`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_TOOL_ERROR,
                retryable: false,
                when: "A mounted MCP server answered `isError: true`.",
                suggestion: "Check the mounted server's error message and logs.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_TOOL_UNNAMEABLE,
                retryable: false,
                when: "A mounted server exposed a tool whose name could not be normalized under the mount prefix.",
                suggestion: "Map or exclude the tool in `[[mount.tools]]`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_TOOL_SCHEMA_UNSUPPORTED,
                retryable: false,
                when: "A mounted tool's input JSON Schema cannot be checked by the host.",
                suggestion: "Adjust the upstream tool schema or exclude the tool in `[[mount.tools]]`.",
            },
            ErrorRow {
                code: plugin_codes::PLUGIN_UNAVAILABLE,
                retryable: true,
                when: "A mounted MCP server could not be reached or stopped responding.",
                suggestion: "Verify the mounted server process or HTTP endpoint is healthy and retry.",
            },
            ErrorRow {
                code: plugin_codes::HOST_UMBEL_PLUGIN_BUSY,
                retryable: true,
                when: "No compiled-plugin turn (`limits.compiled_calls`) opened before the call's deadline; the call did not run.",
                suggestion: "Retry after in-flight calls finish, or raise `limits.compiled_calls`.",
            },
            ErrorRow {
                code: plugin_codes::OUTCOME_UNKNOWN,
                retryable: false,
                when: "A compiled-plugin call started and ran past `limits.compiled_timeout_ms`; it may have made its change.",
                suggestion: "Read the affected state before retrying; do not retry blindly.",
            },
            ErrorRow {
                code: plugin_codes::PACK_INVALID,
                retryable: false,
                when: "A pack manifest (`pack.toml`), file path, size cap, or per-space override breaks a rule.",
                suggestion: "Run `plugin check path=<dir>` and fix the reported pack problem.",
            },
            ErrorRow {
                code: plugin_codes::SKILL_INVALID,
                retryable: false,
                when: "A skill directory, `SKILL.md` frontmatter, or file path breaks a rule.",
                suggestion: "Fix `SKILL.md` frontmatter and file layout, then re-run `plugin check`.",
            },
            ErrorRow {
                code: plugin_codes::SKILL_NAME_RESERVED,
                retryable: false,
                when: "A plugin declares a skill named `setup-umbel` or `build-umbel-plugins`.",
                suggestion: "Rename the plugin's skill so it starts with `<plugin.id>-` and does not use a host skill name.",
            },
        ],
    },
    ErrorSection {
        title: "Spaces, access, events and journaling",
        rows: &[
            ErrorRow {
                code: SPACE_NOT_FOUND,
                retryable: false,
                when: "The requested `space` does not exist in `umbel.toml`.",
                suggestion: "Call `space list` and pass a declared space id.",
            },
            ErrorRow {
                code: SPACE_NOT_READABLE,
                retryable: false,
                when: "The caller's principal is not allowed by the space's `readers` list.",
                suggestion: "Check `[spaces.<id>] readers` and `[access.groups]` in `umbel.toml`.",
            },
            ErrorRow {
                code: INVALID_CURSOR,
                retryable: false,
                when: "A pagination or event cursor is malformed, belongs to another space, is past the head, or uses a retired pre-v2 format.",
                suggestion: "Re-list from the beginning without `after` / `cursor`.",
            },
            ErrorRow {
                code: JOURNAL_UNAVAILABLE,
                retryable: true,
                when: "A command requires a durable journal entry and the journal cannot be written or is not open.",
                suggestion: "Check `state/journal.jsonl` permissions and disk space, or run inside an initialized workspace.",
            },
            ErrorRow {
                code: DISPATCH_ID_MISSING,
                retryable: false,
                when: "A command whose host journal policy requires a dispatch id was called without one.",
                suggestion: "Supply the required dispatch id in the command context.",
            },
            ErrorRow {
                code: LANE_SPACES_REFUSED,
                retryable: false,
                when: "A multi-space (`spaces`) call targeted a command that does not support cross-space execution or named spaces outside its allowed set.",
                suggestion: "Call the command against a single `space` or pass only spaces enabled and readable for that command.",
            },
            ErrorRow {
                code: TASK_LOST,
                retryable: false,
                when: "The host process running a background MCP task stopped or stalled past its lease before completing.",
                suggestion: "Inspect whether a mutating task applied its change before starting a new task.",
            },
            ErrorRow {
                code: TASK_SPACES_UNSUPPORTED,
                retryable: false,
                when: "A caller started a background MCP task with multi-space `spaces` arguments.",
                suggestion: "Run the task against a single `space`.",
            },
            ErrorRow {
                code: TASK_SPACE_UNREADABLE,
                retryable: false,
                when: "A space accessed by a running MCP task was no longer readable by its caller when the task ran.",
                suggestion: "Check space reader permissions before retrying the task.",
            },
        ],
    },
    ErrorSection {
        title: "Stores, backups, memory and backends",
        rows: &[
            ErrorRow {
                code: store_codes::STORE_WRITE_NOT_ALLOWED,
                retryable: false,
                when: "A plugin attempted to write outside its grant's `allow` list.",
                suggestion: "Add the target space or collection to `[plugins.<id>.grants.<grant>] allow`.",
            },
            ErrorRow {
                code: store_codes::STORE_PROVENANCE_REQUIRED,
                retryable: false,
                when: "A store write omitted required provenance fields.",
                suggestion: "Include complete provenance metadata on the write.",
            },
            ErrorRow {
                code: store_codes::STORE_CONFLICT,
                retryable: true,
                when: "An optimistic concurrency precondition (`Expect`) did not match the current revision.",
                suggestion: "Re-read the latest revision and retry the write.",
            },
            ErrorRow {
                code: store_codes::STORE_BUSY,
                retryable: true,
                when: "SQLite or the index writer remained locked past `store.lock_timeout_ms`.",
                suggestion: "Retry after the concurrent writer completes, or increase `store.lock_timeout_ms`.",
            },
            ErrorRow {
                code: store_codes::STORE_CORRUPT,
                retryable: false,
                when: "A store failed integrity or digest verification.",
                suggestion: "Run `store check` and restore from a verified backup if corruption persists.",
            },
            ErrorRow {
                code: store_codes::STORE_IO,
                retryable: false,
                when: "An underlying filesystem or database I/O error occurred.",
                suggestion: "Check disk space, permissions, and backend health.",
            },
            ErrorRow {
                code: store_codes::STORE_VERSION_UNSUPPORTED,
                retryable: false,
                when: "A store's format version is unsupported by this binary.",
                suggestion: "Run `workspace migrate` or use the matching Umbel version.",
            },
            ErrorRow {
                code: store_codes::STORE_UNAVAILABLE,
                retryable: true,
                when: "The configured store backend is not compiled in or cannot be reached.",
                suggestion: "Verify the backend service is running and that this binary enables its store feature.",
            },
            ErrorRow {
                code: store_codes::STORE_BACKUP_EXISTS,
                retryable: false,
                when: "The target backup directory already exists.",
                suggestion: "Pass a new, empty directory path to `store backup` or `workspace backup`.",
            },
            ErrorRow {
                code: store_codes::STORE_BACKUP_DAMAGED,
                retryable: false,
                when: "A backup's manifest or SHA-256 file digests do not match.",
                suggestion: "Use an undamaged backup copy; do not restore from a tampered archive.",
            },
            ErrorRow {
                code: store_codes::STORE_BACKUP_UNSUPPORTED,
                retryable: false,
                when: "The backup format or backend kind cannot be backed up or restored by this command.",
                suggestion: "Check the backup version and backend documentation in `deploy.md`.",
            },
            ErrorRow {
                code: store_codes::STORE_RESTORE_NOT_EMPTY,
                retryable: false,
                when: "The target space or workspace already holds store data or leftover `-wal`/`-journal` files, or, for a workspace restore, any folder under `state/spaces/` holds an `events.jsonl`.",
                suggestion: "Stop servers, move existing store files aside, and restore into a clean target.",
            },
            ErrorRow {
                code: store_codes::STORE_RESTORE_SPACE_MISMATCH,
                retryable: false,
                when: "The backup's space id does not match the target space.",
                suggestion: "Restore the backup into the space id recorded in its manifest.",
            },
            ErrorRow {
                code: store_codes::STORE_RESTORE_CHECK,
                retryable: false,
                when: "Post-restore `store check` failed.",
                suggestion: "Inspect the check diagnostics and verify the backup source.",
            },
            ErrorRow {
                code: store_codes::STORE_RESTORE_INDEX_RETIRED,
                retryable: false,
                when: "The backup's lexical index format is retired.",
                suggestion: "Restore documents and rebuild the search index.",
            },
            ErrorRow {
                code: store_codes::WORKSPACE_RESTORE_CONFIG_CHANGED,
                retryable: false,
                when: "`umbel.toml` changed incompatibly relative to the workspace backup.",
                suggestion: "Restore the matching `umbel.toml` from the backup before restoring state.",
            },
            ErrorRow {
                code: store_codes::WORKSPACE_BACKUP_UNDECLARED,
                retryable: false,
                when: "The backup contains a space or file not declared in the target workspace.",
                suggestion: "Declare the missing space in `umbel.toml` or restore into a matching workspace.",
            },
            ErrorRow {
                code: store_codes::WORKSPACE_LIVE,
                retryable: true,
                when: "A backup with `requireQuiet: true` (or `workspace migrate`'s pre-migration backup) saw a live server, unknown or non-applicable server presence, or unjournaled changes (`retryable: false` on shared deployments where presence is `notApplicable`).",
                suggestion: "Stop every `serve` on this workspace and retry (or omit `requireQuiet: true` on a shared deployment).",
            },
            ErrorRow {
                code: store_codes::BACKUP_SERVERS_RUNNING,
                retryable: false,
                when: "A backup warning: a single-mode server was running when the backup started or ended.",
                suggestion: "Inspect `live.servers` in the result; stop writers or pass `requireQuiet=true` for a quiet backup.",
            },
            ErrorRow {
                code: store_codes::BACKUP_CHANGES_UNJOURNALED,
                retryable: false,
                when: "A workspace backup warning: copied stores hold changes with no journal entry in the backup.",
                suggestion: "Inspect `live.unjournaled` in the result; stop writers or pass `requireQuiet=true` for a copy with none.",
            },
            ErrorRow {
                code: store_codes::BACKUP_PRESENCE_UNKNOWN,
                retryable: false,
                when: "A backup warning: server presence could not be probed or is not applicable in a shared deployment.",
                suggestion: "Inspect `live.servers` in the result and fix `state/locks/serve` permissions or entries if embedded.",
            },
            ErrorRow {
                code: store_codes::MEMORY_QUOTA_EXCEEDED,
                retryable: false,
                when: "Writing a memory record would exceed the configured quota.",
                suggestion: "Forget expired or unneeded memory records, or raise the quota.",
            },
            ErrorRow {
                code: store_codes::MEMORY_KEYS_MISSING,
                retryable: false,
                when: "`memory.keys` is absent for a space with sealed memory.",
                suggestion: "Place the space's `memory.keys` file back before opening or restoring.",
            },
            ErrorRow {
                code: store_codes::MEMORY_KEYS_MISMATCH,
                retryable: false,
                when: "`memory.keys` does not match the space's `memory.sqlite3` database.",
                suggestion: "Restore the matching `memory.keys` file taken for that workspace.",
            },
            ErrorRow {
                code: store_codes::MEMORY_KEY_ABSENT,
                retryable: false,
                when: "A record's individual sealing key was destroyed (forgotten) or is missing.",
                suggestion: "The record cannot be opened once its key has been destroyed.",
            },
            ErrorRow {
                code: store_codes::MEMORY_SEAL_INVALID,
                retryable: false,
                when: "Authenticated decryption of a sealed memory record failed.",
                suggestion: "Run `store check` and restore from a verified backup.",
            },
            ErrorRow {
                code: store_codes::MEMORY_QUERY_TOO_BROAD,
                retryable: false,
                when: "A memory recall query matched more postings than the safety cap allows.",
                suggestion: "Narrow the query with more specific terms or filters.",
            },
            ErrorRow {
                code: store_codes::MEMORY_KEYS_NOT_BACKED_UP,
                retryable: false,
                when: "A space backup or restore guard requires explicit key-backup handling.",
                suggestion: "Back up `memory.keys` separately and place it back before restoring.",
            },
            ErrorRow {
                code: store_codes::SPACE_MOVING,
                retryable: true,
                when: "A space is frozen mid-cutover during `store move`.",
                suggestion: "Wait for `store move` to finish (or abort it) and retry.",
            },
            ErrorRow {
                code: store_codes::SPACE_MOVED,
                retryable: false,
                when: "The space has already moved to another backend.",
                suggestion: "Update `umbel.toml` to point the space at its new backend.",
            },
            ErrorRow {
                code: store_codes::STORE_SCHEMA_TOO_NEW,
                retryable: false,
                when: "The backend database schema is newer than this binary understands.",
                suggestion: "Upgrade Umbel to the version that migrated the backend schema.",
            },
            ErrorRow {
                code: store_codes::STORE_SCHEMA_OUTDATED,
                retryable: false,
                when: "The backend database schema is older than this binary requires.",
                suggestion: "Run `store init` / backend migration before opening.",
            },
            ErrorRow {
                code: store_codes::KEYRING_EPOCH_MISSING,
                retryable: false,
                when: "A row references a keyring epoch whose key is absent or destroyed.",
                suggestion: "Verify keyring configuration and epoch availability.",
            },
            ErrorRow {
                code: store_codes::KEYRING_EPOCH_IN_USE,
                retryable: false,
                when: "An epoch destruction was refused because live rows still reference it.",
                suggestion: "Re-key remaining rows to a newer epoch before destroying the old epoch.",
            },
            ErrorRow {
                code: store_codes::STORE_BACKEND_UNCERTIFIED,
                retryable: false,
                when: "A PostgreSQL backend lacks a verified certification matching this binary, server, and scope.",
                suggestion: "Run `umbel-first-party store certify` against the backend.",
            },
            ErrorRow {
                code: store_codes::KEYRING_UNAVAILABLE,
                retryable: true,
                when: "The configured keyring or external key service cannot be reached.",
                suggestion: "Verify key service connectivity and credentials, then retry.",
            },
            ErrorRow {
                code: store_codes::SPACE_BACKEND_UNSYNCED,
                retryable: false,
                when: "A space's configured backend disagrees with a recorded move.",
                suggestion: "Align `[spaces.<id>]` backend config with the completed move record.",
            },
            ErrorRow {
                code: store_codes::STORE_RESTORE_INVALID,
                retryable: false,
                when: "A space archive failed integrity or schema verification.",
                suggestion: "Re-export or select a valid space archive.",
            },
            ErrorRow {
                code: store_codes::STORE_INDEX_NOT_REBUILT,
                retryable: false,
                when: "Documents were restored, but `knowledge-index` was not registered to rebuild the index and graph.",
                suggestion: "Run `knowledge-index` with `rebuild=true` from a host with the `knowledge` plugin.",
            },
            ErrorRow {
                code: store_codes::STORE_INDEX_REBUILD_FAILED,
                retryable: true,
                when: "Post-import `knowledge-index rebuild=true` failed after documents committed.",
                suggestion: "Run `knowledge-index` with `rebuild=true` once the underlying error is cleared.",
            },
            ErrorRow {
                code: store_codes::SOURCES_STORE_HELD,
                retryable: false,
                when: "A filesystem sync targeted a collection configured as store-held.",
                suggestion: "Manage documents in a store-held collection through store commands, not filesystem sync.",
            },
        ],
    },
    ErrorSection {
        title: "Record lanes",
        rows: &[
            ErrorRow {
                code: record_codes::RECORD_KIND_NOT_DECLARED,
                retryable: false,
                when: "A lane service was called for a record kind not listed in `[[records]]`.",
                suggestion: "Declare the record kind in `umbel-plugin.toml` under `[[records]]`.",
            },
            ErrorRow {
                code: record_codes::RECORD_PRINCIPAL_REQUIRED,
                retryable: false,
                when: "A declared record write had no effective principal.",
                suggestion: "Configure `[principal]` or sign in with a caller identity.",
            },
            ErrorRow {
                code: record_codes::RECORD_FIELD_INVALID,
                retryable: false,
                when: "A record field at a declared text or key pointer violated the declaration's type or size rules.",
                suggestion: "Pass valid values matching the `[[records]]` pointers in `umbel-plugin.toml`.",
            },
            ErrorRow {
                code: record_codes::RECORD_WORDING_FIXED,
                retryable: false,
                when: "A write attempted to mutate the wording of an existing standing record.",
                suggestion: "Create a new wording version instead of mutating an existing standing record.",
            },
            ErrorRow {
                code: record_codes::RECORD_LANE_STALE,
                retryable: true,
                when: "The record kind's lane index is stale or rebuilding.",
                suggestion: "Run `store records-reindex` for the space and kind, then retry.",
            },
            ErrorRow {
                code: record_codes::RECORD_QUERY_INVALID,
                retryable: false,
                when: "A record lane query broke a filter, sort, or limit rule.",
                suggestion: "Fix the query parameters and retry.",
            },
            ErrorRow {
                code: record_codes::RECORD_QUERY_TOO_BROAD,
                retryable: false,
                when: "A ranked record query exceeded the per-call postings budget.",
                suggestion: "Add more selective filters or query terms.",
            },
            ErrorRow {
                code: record_codes::RECORD_KIND_STANDING,
                retryable: false,
                when: "`record_get` or `record_list` was called on a standing record kind.",
                suggestion: "Use the standing-record read APIs so labels and standing are preserved.",
            },
            ErrorRow {
                code: record_codes::RECORD_KIND_NOT_STANDING,
                retryable: false,
                when: "`record_put_cited` or `record_decide` was called on a non-standing record kind.",
                suggestion: "Set `standing = true` on the kind in `[[records]]` or use standard record writes.",
            },
            ErrorRow {
                code: record_codes::RECORD_EVIDENCE_INVALID,
                retryable: false,
                when: "Record evidence was malformed or cited an absent, unreadable, or hash-mismatched document.",
                suggestion: "Re-read the cited document and submit its current content hash.",
            },
            ErrorRow {
                code: record_codes::RECORD_ACCESS_TARGET_INVALID,
                retryable: false,
                when: "An access-inheritance target was malformed, undeclared, absent, or unreadable by the writer.",
                suggestion: "Pass an existing, readable target record of a declared kind.",
            },
            ErrorRow {
                code: record_codes::RECORD_PUTS_TOO_MANY,
                retryable: false,
                when: "A single call exceeded the per-call record write limit.",
                suggestion: "Split the writes into smaller batches.",
            },
            ErrorRow {
                code: record_codes::RECORD_DECISION_NOT_GATED,
                retryable: false,
                when: "A standing decision or mark was attempted outside a `confirm = \"require-human\"` command.",
                suggestion: "Declare `confirm = \"require-human\"` on the command that records standing decisions.",
            },
            ErrorRow {
                code: record_codes::RECORD_DECISION_NOT_THE_PERSON,
                retryable: false,
                when: "A standing decision or mark was attempted by someone other than the space's configured person.",
                suggestion: "Have the space's `[spaces.<id>] person` confirm the decision.",
            },
            ErrorRow {
                code: record_codes::STORE_OWN_SOURCE_MISMATCH,
                retryable: false,
                when: "A document put into a person-owned collection did not match its file on disk.",
                suggestion: "Sync the collection from disk rather than writing mismatched bytes directly.",
            },
            ErrorRow {
                code: record_codes::STORE_OWN_MARK_REFUSED,
                retryable: false,
                when: "A person mark targeted a command-writable collection or a document not backed by its file on disk.",
                suggestion: "Mark only immutable source files in non-command-writable collections.",
            },
            ErrorRow {
                code: STORE_COLLECTION_NOT_OWN,
                retryable: false,
                when: "`store-documents-hold` targeted a collection that is not configured as person-owned in `umbel.toml`.",
                suggestion: "Pass a collection configured as person-owned or mark it under `[spaces.<id>.collections.<name>]`.",
            },
            ErrorRow {
                code: record_codes::RECORD_PROBES_INVALID,
                retryable: false,
                when: "A record evaluation probes file was missing, oversized, or failed schema validation.",
                suggestion: "Fix the probes file to match `record-probes.v1.json` for this space, plugin, and kind.",
            },
            ErrorRow {
                code: record_codes::RECORD_QUOTA_EXCEEDED,
                retryable: false,
                when: "A declared record write exceeded the writer's `[record_quota]` limit.",
                suggestion: "Prune old records or raise `[record_quota]` in `umbel.toml`.",
            },
            ErrorRow {
                code: record_codes::RECORD_MODEL_UNAVAILABLE,
                retryable: false,
                when: "No embedding model was configured for the space, or the configured model failed to load.",
                suggestion: "Configure `[models]` and `[spaces.<id>.meaning]` in `umbel.toml` and check `workspace doctor`.",
            },
        ],
    },
    ErrorSection {
        title: "Hosted auth and person verification",
        rows: &[
            ErrorRow {
                code: PERSON_VERIFICATION_UNAVAILABLE,
                retryable: true,
                when: "Person verification could not reach the identity provider or verify the login.",
                suggestion: "Check the configured person issuer health and retry.",
            },
            ErrorRow {
                code: PERSON_DECISION_EXPIRED,
                retryable: false,
                when: "A pending person-page decision expired (`person.decision_ttl_s`) before confirmation.",
                suggestion: "Start a new decision by calling the gated command again.",
            },
            ErrorRow {
                code: PERSON_VERIFICATION_INSUFFICIENT,
                retryable: false,
                when: "The person login did not satisfy the required `acr` or user-verification `amr` rules.",
                suggestion: "Re-authenticate with passkey/MFA user verification meeting the namespace's policy.",
            },
            ErrorRow {
                code: PERSON_PAGE_BIND_FAILED,
                retryable: false,
                when: "The local or hosted person-page HTTP listener could not bind its configured address.",
                suggestion: "Choose a free bind address under `[person.local]` or `[http.person]` and retry.",
            },
        ],
    },
];

/// Render `docs/guides/reference/errors.md` from the host's error-code tables.
#[must_use]
pub fn render() -> String {
    let mut out = String::new();
    let total: usize = SECTIONS.iter().map(|section| section.rows.len()).sum();
    let _ = writeln!(out, "Reader: Author and deployer.");
    let _ = writeln!(out);
    let _ = writeln!(
        out,
        "<!-- Generated by `umbel guide reference dir=docs/guides/reference` (`UMBEL_UPDATE_GUIDES=1`). Do not edit by hand. -->"
    );
    let _ = writeln!(out);
    let _ = writeln!(out, "# Error codes reference");
    let _ = writeln!(out);
    let _ = writeln!(
        out,
        "Code names are generated directly from the host binary's error-code constants ({total} codes); the retryable flag, trigger, and suggestion columns summarize each code's behavior alongside those constants. Every error returned by Umbel follows the AFD `CommandError` shape with `code`, `message`, `suggestion` and `retryable`."
    );
    let _ = writeln!(out);

    for section in SECTIONS {
        let _ = writeln!(out, "## {}", section.title);
        let _ = writeln!(out);
        let _ = writeln!(out, "| Code | Retryable | When returned | Suggestion |");
        let _ = writeln!(out, "| --- | --- | --- | --- |");
        for row in section.rows {
            let retryable = if row.retryable { "yes" } else { "no" };
            let when = row.when.replace('|', "\\|");
            let suggestion = row.suggestion.replace('|', "\\|");
            let _ = writeln!(
                out,
                "| `{}` | {retryable} | {when} | {suggestion} |",
                row.code
            );
        }
        let _ = writeln!(out);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn every_code_is_unique_and_has_non_empty_suggestion() {
        let mut seen = BTreeSet::new();
        for section in SECTIONS {
            for row in section.rows {
                assert!(
                    seen.insert(row.code),
                    "duplicate error code in guide reference: {}",
                    row.code
                );
                assert!(
                    !row.suggestion.trim().is_empty(),
                    "error code {} has empty suggestion",
                    row.code
                );
            }
        }
    }
}
