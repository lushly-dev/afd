//! The memory store in `store-show`, `store-check` and `store-backup` (phase 3 specification,
//! sections 5.3 and 5.4). Counts, ids, sizes and states only: no text.

use serde_json::{Value, json};
use umbel_store::memory::{ClassCounts, KeyFileState, MemoryClass};
use umbel_store::{MemoryShow, MemoryStore, ReaderFilter, StoreAdmin, StoreError};

use super::store_check::JournalTraceWindow;
use crate::doctor::Check;
use crate::store::command_error;

/// `memory-status`'s default window for `expiringSoon` (pack `policy`, 14 days).
const EXPIRING_SOON_MS: i64 = 14 * 86_400_000;
/// A change newer than this may not have its journal entry yet.
const RECENT_MS: i64 = 60_000;
/// The most trace ids a finding names.
const NAMED: usize = 10;

pub(super) fn key_file_text(state: KeyFileState) -> &'static str {
    match state {
        KeyFileState::Present => "present",
        KeyFileState::Missing => "missing",
        KeyFileState::Mismatch => "mismatch",
    }
}

fn class_counts(counts: &ClassCounts) -> Value {
    json!({
        "live": counts.live,
        "flagged": counts.flagged,
        "notYetValid": counts.not_yet_valid,
        "invalidated": counts.invalidated,
        "expired": counts.expired,
        "expiringSoon": counts.expiring_soon,
    })
}

/// `store-show`'s `memory`: `provisioned`, then the counts by class and state over what the
/// caller can read, the key file's state and the files' sizes; `head` only for a person at the
/// CLI, since it counts what the reader filter hides.
pub(super) fn show(
    memory: &dyn MemoryStore,
    admin_memory: &MemoryShow,
    filter: &ReaderFilter,
    totals: bool,
    now: i64,
) -> Result<Value, afd::CommandError> {
    let fail = |error: StoreError| command_error(&error);
    let counts = match memory.counts(now, EXPIRING_SOON_MS, filter) {
        Ok(counts) => counts,
        Err(StoreError::NotProvisioned) => return Ok(json!({ "provisioned": false })),
        Err(error) => return Err(fail(error)),
    };
    let by_class: serde_json::Map<String, Value> = MemoryClass::ALL
        .iter()
        .map(|class| {
            let counts = counts.by_class.get(class).copied().unwrap_or_default();
            (class.as_str().to_owned(), class_counts(&counts))
        })
        .collect();
    let key_file = match admin_memory.key_status.as_ref() {
        Some(status) => status.file,
        None => memory.key_status().map_err(fail)?.file,
    };
    let mut data = json!({
        "provisioned": true,
        "counts": { "byClass": by_class, "unreadable": counts.unreadable },
        "keyFile": key_file_text(key_file),
        "files": {
            "databaseBytes": admin_memory.database_bytes,
            "walBytes": admin_memory.wal_bytes,
            "keysBytes": admin_memory.keys_bytes,
        },
    });
    if totals {
        data["head"] = json!(admin_memory.head);
    }
    Ok(data)
}

/// D66's cross-check for memory changes: those older than a minute whose trace id the journal
/// does not hold. `None` when the space has no memory store yet, so there is nothing to compare;
/// a backend that cannot list its memory change traces gets a `skip` line saying so (#4548).
pub(super) fn journal_check(
    admin: &dyn StoreAdmin,
    journal: Result<&JournalTraceWindow, &str>,
    now: i64,
) -> Option<Check> {
    const ID: &str = "store.memory_journal";
    const PAGE: u32 = 1000;
    let unreadable =
        |error: StoreError| Check::warn(ID, error.to_string(), "Run workspace-doctor.");
    let mut page = match admin.memory_change_traces(0, PAGE) {
        Ok(page) => page,
        Err(StoreError::NotProvisioned) => return None,
        Err(StoreError::Unsupported(message)) => {
            return Some(Check::skip_with(
                ID,
                &message,
                "Use a store backend that lists memory change traces to compare memory with the journal.",
            ));
        }
        Err(error) => return Some(unreadable(error)),
    };
    let journal = match journal {
        Ok(journal) => journal,
        Err(message) => return Some(Check::warn(ID, message.to_owned(), "Run workspace-doctor.")),
    };
    let mut missing: Vec<String> = Vec::new();
    while let Some(last) = page.last().map(|entry| entry.rev) {
        for entry in &page {
            let within_retention = journal
                .retained_since_ms
                .is_none_or(|floor| entry.at >= floor);
            if let Some(trace) = &entry.trace_id
                && now - entry.at > RECENT_MS
                && within_retention
                && !journal.traces.contains(trace)
                && !missing.contains(trace)
            {
                missing.push(trace.clone());
            }
        }
        if page.len() < PAGE as usize {
            break;
        }
        page = match admin.memory_change_traces(last, PAGE) {
            Ok(page) => page,
            Err(error) => return Some(unreadable(error)),
        };
    }
    Some(if missing.is_empty() {
        Check::pass(
            ID,
            "every memory change older than a minute has a journal entry",
        )
    } else {
        Check::warn(
            ID,
            format!(
                "{} memory change(s) older than a minute have no journal entry (trace ids: {})",
                missing.len(),
                missing
                    .iter()
                    .take(NAMED)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            "A crash between a memory write and its journal entry leaves this; nothing is lost but the audit line.",
        )
    })
}
