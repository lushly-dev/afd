//! Streaming archive file reader and k-way canonical merge iterator (phase 6 specification,
//! sections 2.2, 6.1 and 6.2).
//!
//! Each JSONL file listed in `manifest.json` is opened via [`super::open_regular_nofollow`],
//! validated line-by-line for UTF-8, `archive-item.v1.json` shape, matching file ownership, and
//! strict intra-file canonical sort order, and checked against its manifest `sha256` and `items`
//! count at EOF. [`CanonicalArchiveStream`] merges all open files in strict global
//! [`ArchiveSortKey`] order so items whose canonical sort ranks span files (such as
//! `MemoryErasure` and `MemoryReceipt` in `memory.jsonl` after `memory-keys.jsonl` and
//! `memory-changes.jsonl`) stream in exact section 6.1 order without holding documents or records
//! in memory.

use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use afd::CommandError;
use sha2::{Digest, Sha256};
use umbel_store::StoreError;
use umbel_store::archive::{ArchiveFileEntry, ArchiveItem, ArchiveManifest, ArchiveSortKey};

use super::{max_archive_line_bytes, open_regular_nofollow, restore_invalid, sha256_hex};
use crate::commands::backup_files::plain_relative;

/// Streaming reader over one archive JSONL file, computing its SHA-256 digest and verifying
/// per-file item count, file ownership, and intra-file canonical sort order.
pub(crate) struct ArchiveFileReader {
    name: String,
    expected_sha: String,
    expected_items: u64,
    reader: BufReader<File>,
    sha: Sha256,
    raw_line: Vec<u8>,
    seen_bytes: u64,
    seen_items: u64,
    prev_key: Option<ArchiveSortKey>,
    finished: bool,
}

impl ArchiveFileReader {
    /// Open and prepare one manifest file entry for streaming reads.
    pub(crate) fn open(backup_dir: &Path, entry: &ArchiveFileEntry) -> Result<Self, CommandError> {
        let name = &entry.name;
        if !plain_relative(name) || name.contains('/') {
            return Err(restore_invalid(
                format!("archive file `{name}` is not a plain file name"),
                Some(name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        let path = backup_dir.join(name);
        let file = open_regular_nofollow(&path, name)?;
        Ok(Self {
            name: name.clone(),
            expected_sha: entry.sha256.clone(),
            expected_items: entry.items,
            reader: BufReader::new(file),
            sha: Sha256::new(),
            raw_line: Vec::new(),
            seen_bytes: 0,
            seen_items: 0,
            prev_key: None,
            finished: false,
        })
    }

    /// Name of this archive file.
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    /// Bytes read so far from this file.
    pub(crate) fn seen_bytes(&self) -> u64 {
        self.seen_bytes
    }

    /// Items read so far from this file.
    pub(crate) fn seen_items(&self) -> u64 {
        self.seen_items
    }

    /// Read and validate the next item from this file, verifying its SHA-256 and item count at
    /// EOF before returning `Ok(None)`.
    pub(crate) fn next_item(
        &mut self,
    ) -> Result<Option<(ArchiveSortKey, ArchiveItem)>, CommandError> {
        if self.finished {
            return Ok(None);
        }
        self.raw_line.clear();
        let line_limit = max_archive_line_bytes(&self.name);
        let read = (&mut self.reader)
            .take((line_limit + 1) as u64)
            .read_until(b'\n', &mut self.raw_line)
            .map_err(|e| {
                restore_invalid(
                    format!("reading archive file `{}` failed: {e}", self.name),
                    Some(&self.name),
                    "Restore from an undamaged archive written by store-backup.",
                )
            })?;
        if self.raw_line.len() > line_limit {
            return Err(restore_invalid(
                format!(
                    "archive file `{}` holds a line exceeding the {line_limit} byte limit",
                    self.name
                ),
                Some(&self.name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        if read == 0 {
            self.finished = true;
            let actual_sha = sha256_hex(&self.sha.finalize_reset());
            if actual_sha != self.expected_sha {
                return Err(restore_invalid(
                    format!(
                        "archive file `{}` does not match its manifest sha256",
                        self.name
                    ),
                    Some(&self.name),
                    "Restore from an undamaged archive written by store-backup.",
                ));
            }
            if self.seen_items != self.expected_items {
                return Err(restore_invalid(
                    format!(
                        "archive file `{}` holds {} items, manifest expects {}",
                        self.name, self.seen_items, self.expected_items
                    ),
                    Some(&self.name),
                    "Restore from an undamaged archive written by store-backup.",
                ));
            }
            return Ok(None);
        }

        self.sha.update(&self.raw_line);
        self.seen_bytes += read as u64;

        let line_str = std::str::from_utf8(&self.raw_line).map_err(|_| {
            restore_invalid(
                format!("archive file `{}` contains invalid UTF-8", self.name),
                Some(&self.name),
                "Restore from an undamaged archive written by store-backup.",
            )
        })?;
        let trimmed = line_str.trim_end_matches(['\n', '\r']);
        if trimmed.is_empty() {
            return Err(restore_invalid(
                format!("archive file `{}` contains an empty line", self.name),
                Some(&self.name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        let item = ArchiveItem::from_json(trimmed).map_err(|e| {
            restore_invalid(
                format!("invalid item in `{}`: {e}", self.name),
                Some(&self.name),
                "Restore from an undamaged archive written by store-backup.",
            )
        })?;
        if item.file_name() != self.name.as_str() {
            return Err(restore_invalid(
                format!(
                    "archive file `{}` holds a `{}` item",
                    self.name,
                    item.file_name()
                ),
                Some(&self.name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        let sort_key = item.sort_key();
        if let Some(prev) = &self.prev_key
            && &sort_key <= prev
        {
            return Err(restore_invalid(
                format!(
                    "archive file `{}` items are out of canonical order or duplicated",
                    self.name
                ),
                Some(&self.name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        self.prev_key = Some(sort_key.clone());
        self.seen_items += 1;
        Ok(Some((sort_key, item)))
    }
}

/// K-way canonical merge stream over every file listed in `manifest.json`.
///
/// Holds at most one peeked item per archive file (at most 7 files), yielding items in strict
/// global [`ArchiveSortKey`] order while verifying every file's SHA-256 digest and item count.
pub(crate) struct CanonicalArchiveStream {
    readers: Vec<ArchiveFileReader>,
    peeked: Vec<Option<(ArchiveSortKey, ArchiveItem)>>,
    prev_global: Option<ArchiveSortKey>,
}

impl CanonicalArchiveStream {
    /// Open every file listed in `manifest.files` and prime the k-way merge buffer.
    pub(crate) fn open(
        backup_dir: &Path,
        manifest: &ArchiveManifest,
    ) -> Result<Self, CommandError> {
        let mut readers = Vec::with_capacity(manifest.files.len());
        let mut peeked = Vec::with_capacity(manifest.files.len());
        for entry in &manifest.files {
            let mut reader = ArchiveFileReader::open(backup_dir, entry)?;
            let first = reader.next_item()?;
            readers.push(reader);
            peeked.push(first);
        }
        Ok(Self {
            readers,
            peeked,
            prev_global: None,
        })
    }

    /// Yield the next `(file_name, ArchiveItem)` in strict global canonical order.
    pub(crate) fn next_with_file(&mut self) -> Result<Option<(&str, ArchiveItem)>, CommandError> {
        let mut best_idx: Option<usize> = None;
        for (idx, slot) in self.peeked.iter().enumerate() {
            let Some((key, _)) = slot else {
                continue;
            };
            match best_idx {
                None => best_idx = Some(idx),
                Some(cur) => {
                    if let Some((cur_key, _)) = &self.peeked[cur]
                        && key < cur_key
                    {
                        best_idx = Some(idx);
                    }
                }
            }
        }
        let Some(idx) = best_idx else {
            return Ok(None);
        };
        let (key, item) = self.peeked[idx]
            .take()
            .ok_or_else(|| restore_invalid("archive stream lost peeked item", None, "Retry."))?;
        if let Some(prev) = &self.prev_global
            && &key <= prev
        {
            let name = self.readers[idx].name();
            return Err(restore_invalid(
                format!("archive file `{name}` contains duplicate or out-of-order item"),
                Some(name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        self.prev_global = Some(key);
        self.peeked[idx] = self.readers[idx].next_item()?;
        Ok(Some((self.readers[idx].name(), item)))
    }

    /// Total bytes read across all archive files so far.
    pub(crate) fn total_bytes(&self) -> u64 {
        self.readers.iter().map(ArchiveFileReader::seen_bytes).sum()
    }

    /// Total items read across all archive files so far.
    pub(crate) fn total_items(&self) -> u64 {
        self.readers.iter().map(ArchiveFileReader::seen_items).sum()
    }
}

/// Adapter that turns [`CanonicalArchiveStream`] + a per-item transform closure into a
/// `StoreError`-yielding iterator for `StoreAdmin::import` / `import_with_memory_keys`.
pub(crate) struct TransformingArchiveIter<F> {
    stream: CanonicalArchiveStream,
    transform: F,
    failed: bool,
    last_cmd_error: Option<CommandError>,
}

impl<F> TransformingArchiveIter<F>
where
    F: FnMut(ArchiveItem) -> Result<ArchiveItem, CommandError>,
{
    pub(crate) fn new(stream: CanonicalArchiveStream, transform: F) -> Self {
        Self {
            stream,
            transform,
            failed: false,
            last_cmd_error: None,
        }
    }

    pub(crate) fn take_command_error(&mut self) -> Option<CommandError> {
        self.last_cmd_error.take()
    }
}

impl<F> Iterator for TransformingArchiveIter<F>
where
    F: FnMut(ArchiveItem) -> Result<ArchiveItem, CommandError>,
{
    type Item = Result<ArchiveItem, StoreError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.failed {
            return None;
        }
        match self.stream.next_with_file() {
            Ok(Some((_, item))) => match (self.transform)(item) {
                Ok(out) => Some(Ok(out)),
                Err(cmd_err) => {
                    self.failed = true;
                    let msg = cmd_err.message.clone();
                    self.last_cmd_error = Some(cmd_err);
                    Some(Err(StoreError::Invalid(msg)))
                }
            },
            Ok(None) => None,
            Err(cmd_err) => {
                self.failed = true;
                let msg = cmd_err.message.clone();
                self.last_cmd_error = Some(cmd_err);
                Some(Err(StoreError::Invalid(msg)))
            }
        }
    }
}
