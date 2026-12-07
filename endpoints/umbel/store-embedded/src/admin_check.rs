//! Store health checks and finding builders used by [`crate::admin::EmbeddedSpaceAdmin`].

use umbel_store::{CheckFinding, CheckSeverity, MemoryStore, StoreError};

use crate::SqliteStore;
use crate::admin_hooks::AdminHooks;
use crate::memory::SqliteMemoryStore;

pub(crate) fn check_change_log_consistency(
    sqlite: &SqliteStore,
) -> Result<Option<String>, StoreError> {
    sqlite.pool().with_admin(|conn| {
        let (count, min_rev, max_rev): (i64, Option<i64>, Option<i64>) = conn.query_row(
            "SELECT COUNT(*), MIN(rev), MAX(rev) FROM changes",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if count > 0 && (min_rev != Some(1) || max_rev != Some(count)) {
            return Ok(Some(format!(
                "change revisions are not dense 1..={count} (min={min_rev:?}, max={max_rev:?})"
            )));
        }
        let max = max_rev.unwrap_or(0);
        let ahead_doc: Option<String> = rusqlite::OptionalExtension::optional(conn.query_row(
            "SELECT doc FROM documents WHERE rev > ?1 LIMIT 1",
            [max],
            |r| r.get(0),
        ))?;
        if let Some(doc) = ahead_doc {
            return Ok(Some(format!(
                "document `{doc}` has revision past change log head ({max})"
            )));
        }
        let missing_change: Option<String> =
            rusqlite::OptionalExtension::optional(conn.query_row(
                "SELECT d.doc FROM documents d WHERE NOT EXISTS
             (SELECT 1 FROM changes c WHERE c.rev = d.rev AND c.target = d.doc) LIMIT 1",
                [],
                |r| r.get(0),
            ))?;
        if let Some(doc) = missing_change {
            return Ok(Some(format!(
                "document `{doc}` has no matching change log entry at its revision"
            )));
        }
        // The put that wrote a document's revision logged its content hash, and the write of a
        // record its body's: a log entry that names another hash is not the change it records.
        let wrong_hash: Option<String> = rusqlite::OptionalExtension::optional(conn.query_row(
            "SELECT d.doc FROM documents d JOIN changes c ON c.rev = d.rev AND c.target = d.doc
             WHERE c.kind <> 'put' OR c.content_hash IS NOT d.content_hash
             UNION ALL
             SELECT r.ns || '/' || r.kind || '/' || r.id FROM records r
             JOIN changes c ON c.rev = r.rev AND c.target = r.ns || '/' || r.kind || '/' || r.id
             WHERE c.kind <> 'record' OR c.content_hash IS NOT r.content_hash
             LIMIT 1",
            [],
            |r| r.get(0),
        ))?;
        if let Some(target) = wrong_hash {
            return Ok(Some(format!(
                "`{target}`'s change log entry at its revision names another content hash"
            )));
        }
        Ok(None)
    })
}

/// Whether `error` says something about the call rather than the stored data: a lock wait past
/// the timeout, an unreachable backend, or a space that froze or retired while the check ran.
/// `check` returns such an error for the caller to retry or act on, instead of a finding that
/// says to restore from a backup (`#3934`).
pub(crate) fn not_a_finding(error: &StoreError) -> bool {
    matches!(
        error,
        StoreError::Busy
            | StoreError::Unavailable { .. }
            | StoreError::Frozen
            | StoreError::Retired { .. }
    )
}

pub(crate) fn check_memory(
    memory: &SqliteMemoryStore,
    hooks: &AdminHooks,
) -> Result<Vec<CheckFinding>, StoreError> {
    let mut out = Vec::new();
    let checkpoint = memory.checkpoint();
    let check = match hooks.check_read("memory", || memory.check_for_admin()) {
        Ok(check) => check,
        Err(error) if not_a_finding(&error) => return Err(error),
        Err(StoreError::NotProvisioned) => {
            out.push(finding_pass(
                "store.memory",
                "the memory store is not provisioned: nothing has been written to it",
            ));
            return Ok(out);
        }
        Err(StoreError::KeysMissing) => {
            out.push(finding_fail(
                "store.memory_keys",
                "MEMORY_KEYS_MISSING: memory.keys does not exist beside memory.sqlite3",
                "Restore memory.keys from your own backup; or, to start empty, stop every process using the space and remove memory.sqlite3 with its -wal and -shm, which loses all memory.",
            ));
            return Ok(out);
        }
        Err(StoreError::KeysMismatch) => {
            out.push(finding_fail(
                "store.memory_keys",
                "MEMORY_KEYS_MISMATCH: memory.keys does not belong to memory.sqlite3",
                "Put back the memory.keys that belongs to this memory.sqlite3; or restore memory.sqlite3. Never remove either file while you want its memory.",
            ));
            return Ok(out);
        }
        Err(error) => {
            out.push(finding_fail(
                "store.memory",
                format!("the memory store cannot be checked: {error}"),
                "Restore memory.sqlite3 from a store-backup, beside its memory.keys.",
            ));
            return Ok(out);
        }
    };
    out.push(if check.integrity.is_empty() {
        finding_pass(
            "store.memory",
            "SQLite's integrity check of memory.sqlite3 passed",
        )
    } else {
        finding_fail(
            "store.memory",
            format!(
                "SQLite reports on memory.sqlite3: {}",
                check.integrity.join("; ")
            ),
            "Restore memory.sqlite3 from a store-backup, beside its memory.keys.",
        )
    });
    out.push(if check.keys_integrity.is_empty() {
        finding_pass(
            "store.memory_keys",
            format!(
                "memory.keys belongs to this database and passes its integrity check; {} orphan key(s), {} unsettled marker(s)",
                check.orphans, check.unsettled
            ),
        )
    } else {
        finding_fail(
            "store.memory_keys",
            format!(
                "SQLite reports on memory.keys: {}",
                check.keys_integrity.join("; ")
            ),
            "Restore memory.keys from your own backup.",
        )
    });
    let counts_agree = check.indexed == check.derived && check.indexed == check.fts_rows;
    out.push(match (&check.fts, counts_agree) {
        (None, true) => finding_pass(
            "store.memory_index",
            format!(
                "the lexical lane holds the {} indexed record(s)",
                check.indexed
            ),
        ),
        (Some(error), _) => finding_fail(
            "store.memory_index",
            format!("FTS5's integrity check fails: {error}"),
            "Run memory-reindex: the lexical lane is rebuilt from the sealed records.",
        ),
        (None, false) => finding_fail(
            "store.memory_index",
            format!(
                "indexed records ({}), derived rows ({}) and index rows ({}) differ",
                check.indexed, check.derived, check.fts_rows
            ),
            "Run memory-reindex: the lexical lane is rebuilt from the sealed records.",
        ),
    });
    out.push(if check.access.is_empty() {
        finding_pass(
            "store.memory_access",
            "every memory record and change has an access token",
        )
    } else {
        finding_fail(
            "store.memory_access",
            format!("rows without an access token: {}", check.access.join(", ")),
            "Restore memory.sqlite3 from a store-backup.",
        )
    });
    let unreadable = check.absent.len() + check.seal_invalid.len();
    out.push(if unreadable > 0 || !check.not_indexed.is_empty() {
        finding_fail(
            "store.memory_rows",
            format!(
                "records that do not open: {} with no key entry (MEMORY_KEY_ABSENT), {} whose seal fails (MEMORY_SEAL_INVALID), {} not indexed",
                check.absent.len(),
                check.seal_invalid.len(),
                check.not_indexed.len()
            ),
            "Restore memory.keys from your own backup, or forget the records that do not open.",
        )
    } else if !check.marked.is_empty() {
        finding_warn(
            "store.memory_rows",
            format!(
                "{} record(s) whose key was destroyed still have rows: a file-level copy was put back",
                check.marked.len()
            ),
            "Run memory-reindex, which removes them and their plaintext index rows.",
        )
    } else if check.unsettled > 0 {
        finding_warn(
            "store.memory_rows",
            format!(
                "{} erasure(s) have not finished their checkpoint",
                check.unsettled
            ),
            "Close the processes holding the space and run store-check again; the next memory write retries too.",
        )
    } else {
        finding_pass(
            "store.memory_rows",
            "every memory record opens under its key",
        )
    });
    if let Err(error) = checkpoint {
        out.push(finding_warn(
            "store.memory_checkpoint",
            format!("the memory checkpoint failed: {error}"),
            "Retry store-check later.",
        ));
    }
    Ok(out)
}

pub(crate) fn finding_pass(id: &str, message: impl Into<String>) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Pass,
        message: message.into(),
        suggestion: None,
    }
}

pub(crate) fn finding_warn(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Warn,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}

pub(crate) fn finding_fail(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Fail,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::not_a_finding;
    use umbel_store::StoreError;

    /// A lock wait, an unreachable backend or a space that froze or retired mid-check is returned
    /// to the caller; damage or an unreadable file stays a finding (#3934).
    #[test]
    fn only_damage_becomes_a_finding() {
        for error in [
            StoreError::Busy,
            StoreError::Unavailable { retryable: true },
            StoreError::Unavailable { retryable: false },
            StoreError::Frozen,
            StoreError::Retired { to: None },
        ] {
            assert!(not_a_finding(&error), "{error:?}");
        }
        for error in [
            StoreError::Corrupt("bad page".to_owned()),
            StoreError::Io("short read".to_owned()),
            StoreError::KeysMissing,
            StoreError::KeysMismatch,
            StoreError::NotProvisioned,
        ] {
            assert!(!not_a_finding(&error), "{error:?}");
        }
    }
}
