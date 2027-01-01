//! Draft uploads are separate from the immutable provider log. Only the
//! completed list on the draft names live blobs. The store lock serializes
//! appends, revision checks and reclamation even across engine restarts.
use std::collections::HashSet;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::time::Duration;

use super::{DraftRow, Store, StoreError};
use crate::home::{create_private_dir, create_private_file, replace_private_file};
use crate::log::{BlobId, LogError};

const DAY: Duration = Duration::from_secs(86400);

fn expired(entry: &fs::Metadata) -> io::Result<bool> {
    Ok(entry.modified()?.elapsed().is_ok_and(|age| age >= DAY))
}

impl Store {
    pub(crate) fn remember_size_limit(
        &self,
        id: i64,
        limit: Option<usize>,
    ) -> Result<(), StoreError> {
        self.connection.execute(
            "UPDATE draft SET size_limit=?1 WHERE id=?2",
            rusqlite::params![limit.map(|n| n.min(25_000_000) as i64), id],
        )?;
        Ok(())
    }
    /// Sweep orphaned hashes after a crash, send, removal or permanent discard.
    /// A discarded draft can still be restored, and an unknown send can reopen.
    pub(super) fn collect_files(&self) -> Result<(), StoreError> {
        if !self.file_directory.exists() {
            return Ok(());
        }
        if self.file_directory.is_symlink() {
            return Err(StoreError::Conflict);
        }
        let mut query = self.connection.prepare(
            "SELECT json_extract(value,'$.sha256') FROM draft, json_each(draft.files)
             WHERE send_state != 'sent'",
        )?;
        let live = query
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        let sweep = || -> io::Result<()> {
            for entry in fs::read_dir(&self.file_directory)? {
                let entry = entry?;
                let name = entry.file_name();
                let name = name.to_string_lossy();
                let mut parts = name.split('.');
                let hash = parts.next().unwrap_or_default();
                // replace_private_file may have stopped before its atomic rename.
                let disposable = match (parts.next(), parts.next(), parts.next(), parts.next()) {
                    (None, None, None, None) => !live.contains(hash),
                    (Some("part"), None, None, None) => expired(&entry.metadata()?)?,
                    (Some(pid), Some(counter), Some("partial"), None) => {
                        pid.parse::<u32>().is_ok() && counter.parse::<u64>().is_ok()
                    }
                    _ => false,
                };
                if disposable
                    && hash.len() == 64
                    && hash.bytes().all(|b| b.is_ascii_hexdigit())
                    && entry.file_type()?.is_file()
                {
                    let _ = fs::remove_file(entry.path());
                }
            }
            Ok(())
        };
        sweep().map_err(LogError::Io)?;
        Ok(())
    }

    pub(crate) fn save_files(&self, row: &mut DraftRow, now: i64) -> Result<(), StoreError> {
        let files = serde_json::to_string(&row.files).map_err(|_| StoreError::Conflict)?;
        if self.connection.execute(
            "UPDATE draft SET files=?1, size_limit=?2, updated_at=?3, revision=revision+1
           WHERE id=?4 AND revision=?5 AND discarded_at IS NULL AND send_state='none'",
            rusqlite::params![
                files,
                row.size_limit.map(|n| n.min(25_000_000) as i64),
                now,
                row.id,
                row.revision
            ],
        )? != 1
        {
            return Err(StoreError::Conflict);
        }
        row.revision += 1;
        row.updated_at = now;
        let _ = self.collect_files();
        Ok(())
    }

    /// A retry can resume only after the app compares its file to this prefix.
    pub(crate) fn staged_prefix(
        &self,
        key: BlobId,
        size: usize,
    ) -> io::Result<Option<(usize, String)>> {
        let path = self.file_directory.join(format!("{}.part", key.to_hex()));
        if !path.try_exists()? {
            return Ok(None);
        }
        if self.file_directory.is_symlink() || !path.symlink_metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut data = Vec::new();
        fs::File::open(&path)?
            .take(size as u64 + 1)
            .read_to_end(&mut data)?;
        if data.is_empty() || data.len() >= size {
            // A failed first write or a crash before promotion left no
            // resumable prefix. No completed draft refers to staging files.
            fs::remove_file(path)?;
            return Ok(None);
        }
        Ok(Some((data.len(), BlobId::of(&data).to_hex())))
    }

    /// Append only at the next offset. The staging key includes the draft,
    /// revision and all declared file facts, never a user-supplied path.
    pub(crate) fn stage_file(
        &self,
        key: BlobId,
        from: usize,
        window: &[u8],
        size: usize,
    ) -> io::Result<Option<Vec<u8>>> {
        create_private_dir(&self.file_directory)?;
        if self.file_directory.is_symlink() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let path = self.file_directory.join(format!("{}.part", key.to_hex()));
        if let Ok(meta) = path.symlink_metadata() {
            if !meta.is_file() {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            if expired(&meta)? {
                fs::remove_file(&path)?;
            }
        }
        let mut file = if from == 0 {
            create_private_file(&path)?
        } else {
            fs::OpenOptions::new().read(true).write(true).open(&path)?
        };
        if file.seek(SeekFrom::End(0))? != from as u64 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if let Err(error) = file.write_all(window) {
            file.set_len(from as u64)?;
            return Err(error);
        }
        if from + window.len() < size {
            return Ok(None);
        }
        file.rewind()?;
        let mut data = Vec::with_capacity(size);
        file.take(size as u64 + 1).read_to_end(&mut data)?;
        fs::remove_file(path)?;
        if data.len() != size {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Some(data))
    }

    pub(crate) fn keep_file(&self, id: BlobId, bytes: &[u8]) -> Result<(), StoreError> {
        replace_private_file(&self.file_directory.join(id.to_hex()), bytes)
            .map_err(LogError::Io)?;
        Ok(())
    }

    /// The caller sends this very buffer. Never re-open a checked path to send it.
    pub(crate) fn verified_files(&self, row: &DraftRow) -> Result<Vec<Vec<u8>>, StoreError> {
        row.files
            .iter()
            .map(|file| {
                if file.sha256.len() != 64
                    || !file.sha256.bytes().all(|b| b.is_ascii_hexdigit())
                    || file.size > 25_000_000
                {
                    return Err(StoreError::Conflict);
                }
                let mut data = Vec::new();
                fs::File::open(self.file_directory.join(&file.sha256))
                    .and_then(|f| f.take(file.size as u64 + 1).read_to_end(&mut data))
                    .map_err(LogError::Io)?;
                if data.len() != file.size || BlobId::of(&data).to_hex() != file.sha256 {
                    return Err(StoreError::Conflict);
                }
                Ok(data)
            })
            .collect()
    }
}
