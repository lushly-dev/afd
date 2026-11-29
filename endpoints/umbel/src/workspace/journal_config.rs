//! `[journal]` configuration (versions 1 to 9; D230 adds read policy, segmentation, retention
//! and sync policy additively to version 9 per D188).

use toml::Table;

use super::config::Reader;
use super::error::WorkspaceError;

/// `[journal]` keys admitted in configuration versions 1 to 8.
pub(super) const JOURNAL_KEYS: &[&str] = &["record_failures", "lock_timeout_ms"];
/// `[journal]` keys admitted in configuration version 9 (D230, additive per D188).
pub(super) const JOURNAL_KEYS_V9: &[&str] = &[
    "record_failures",
    "lock_timeout_ms",
    "reads",
    "segment_bytes",
    "max_segments",
    "max_age_days",
    "sync",
];

/// Default maximum active journal segment size before rotation (16 MiB, D230).
pub const DEFAULT_JOURNAL_SEGMENT_BYTES: u64 = 16 * 1024 * 1024;
/// Minimum allowed `journal.segment_bytes` (4 KiB).
pub const MIN_JOURNAL_SEGMENT_BYTES: u64 = 4_096;
/// Maximum allowed `journal.segment_bytes` (1 GiB).
pub const MAX_JOURNAL_SEGMENT_BYTES: u64 = 1024 * 1024 * 1024;
/// Default maximum retained closed journal segments (D230). `0` disables the count limit.
pub const DEFAULT_JOURNAL_MAX_SEGMENTS: u64 = 16;
/// Maximum allowed `journal.max_segments`.
pub const MAX_JOURNAL_MAX_SEGMENTS: u64 = 10_000;
/// Default maximum age of closed journal segments in days (D230). `0` disables the age limit.
pub const DEFAULT_JOURNAL_MAX_AGE_DAYS: u64 = 30;
/// Maximum allowed `journal.max_age_days` (10 years).
pub const MAX_JOURNAL_MAX_AGE_DAYS: u64 = 3_650;

/// Whether read-only commands are written to the journal (`journal.reads`, D230).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum JournalReads {
    /// Only mutations, gated/audit commands and embedder-policy commands are journaled (the
    /// default). Ordinary reads are skipped.
    #[default]
    Off,
    /// Reads are journaled in content-free digest form.
    Digest,
    /// All non-`auth-*` commands are journaled; commands declaring `journal.mode = "digest"` stay
    /// digest.
    All,
}

impl JournalReads {
    /// The configuration spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Digest => "digest",
            Self::All => "all",
        }
    }
}

/// How the journal flushes writes to disk (`journal.sync`, D230).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum JournalSync {
    /// Coalesce concurrent writers into one write and one `sync_data` per batch (the default).
    #[default]
    Group,
    /// Call `sync_data` on every entry without batching.
    Always,
    /// Write without calling `sync_data` (buffered OS writes only).
    None,
}

impl JournalSync {
    /// The configuration spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Group => "group",
            Self::Always => "always",
            Self::None => "none",
        }
    }
}

/// `[journal]`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct JournalConfig {
    /// Whether failed calls are journaled.
    pub record_failures: bool,
    /// How long an append waits for the workspace lock.
    pub lock_timeout_ms: u64,
    /// Whether read-only commands are journaled (D230); `Off` by default.
    pub reads: JournalReads,
    /// Target active segment size in bytes before rotation into `state/journal/` (D230).
    pub segment_bytes: u64,
    /// Maximum closed segments kept after rotation (`0` = unlimited, D230).
    pub max_segments: u64,
    /// Maximum age of closed segments in days (`0` = unlimited, D230).
    pub max_age_days: u64,
    /// Durability policy for journal appends (D230); `Group` by default.
    pub sync: JournalSync,
}

/// Parse `[journal]` for configuration version `version`.
pub(super) fn parse(
    section: Option<&Table>,
    version: u32,
) -> Result<JournalConfig, WorkspaceError> {
    let journal = Reader::new(section, "journal");
    let reads = if version >= 9 {
        match journal.string("reads")?.as_deref() {
            None | Some("off") => JournalReads::Off,
            Some("digest") => JournalReads::Digest,
            Some("all") => JournalReads::All,
            Some(_) => {
                return Err(WorkspaceError::config_invalid(
                    "journal.reads",
                    "must be \"off\", \"digest\" or \"all\"",
                ));
            }
        }
    } else {
        JournalReads::Off
    };
    let sync = if version >= 9 {
        match journal.string("sync")?.as_deref() {
            None | Some("group") => JournalSync::Group,
            Some("always") => JournalSync::Always,
            Some("none") => JournalSync::None,
            Some(_) => {
                return Err(WorkspaceError::config_invalid(
                    "journal.sync",
                    "must be \"group\", \"always\" or \"none\"",
                ));
            }
        }
    } else {
        JournalSync::Group
    };
    let segment_bytes = if version >= 9 {
        journal
            .integer(
                "segment_bytes",
                i64::try_from(MIN_JOURNAL_SEGMENT_BYTES).unwrap_or(4_096),
                i64::try_from(MAX_JOURNAL_SEGMENT_BYTES).unwrap_or(i64::MAX),
            )?
            .unwrap_or(DEFAULT_JOURNAL_SEGMENT_BYTES)
    } else {
        DEFAULT_JOURNAL_SEGMENT_BYTES
    };
    let max_segments = if version >= 9 {
        journal
            .integer(
                "max_segments",
                0,
                i64::try_from(MAX_JOURNAL_MAX_SEGMENTS).unwrap_or(i64::MAX),
            )?
            .unwrap_or(DEFAULT_JOURNAL_MAX_SEGMENTS)
    } else {
        DEFAULT_JOURNAL_MAX_SEGMENTS
    };
    let max_age_days = if version >= 9 {
        journal
            .integer(
                "max_age_days",
                0,
                i64::try_from(MAX_JOURNAL_MAX_AGE_DAYS).unwrap_or(i64::MAX),
            )?
            .unwrap_or(DEFAULT_JOURNAL_MAX_AGE_DAYS)
    } else {
        DEFAULT_JOURNAL_MAX_AGE_DAYS
    };
    Ok(JournalConfig {
        record_failures: journal.boolean("record_failures")?.unwrap_or(true),
        lock_timeout_ms: journal
            .integer("lock_timeout_ms", 100, 600_000)?
            .unwrap_or(10_000),
        reads,
        segment_bytes,
        max_segments,
        max_age_days,
        sync,
    })
}
