//! The memory key rule every space archive import applies, shared by both stores and the host
//! (phase 6 specification, section 6.2; D245, D251, #4539 review row 26).
//!
//! - Coverage (case a): every live memory record has exactly one `memory-keys.jsonl` descriptor
//!   and every descriptor names a live record. [`MemoryKeyCoverage`] collects both sides in any
//!   item order and decides only in [`MemoryKeyCoverage::finish`].
//! - Key material (case b): every live record's key is supplied, or was destroyed by a forget or
//!   purge (D83). [`CoveredMemoryKeys::require_key_material`] asks the importer where each key
//!   stands and refuses the first that is absent. An import fails closed rather than writing a
//!   record no reader can open.

use std::collections::{BTreeMap, BTreeSet};

use crate::error::{Result, StoreError};

use super::ArchiveMemoryKey;

/// Where a live record's key is, as its archive descriptor names it (never the key bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyDescriptor {
    /// In an embedded `memory.keys` file with this `store_id`.
    Keyfile {
        /// The key file's `store_id`.
        store_id: String,
    },
    /// Wrapped under a keyring epoch.
    Wrapped {
        /// The epoch number.
        epoch: u64,
    },
}

impl From<&ArchiveMemoryKey> for KeyDescriptor {
    fn from(key: &ArchiveMemoryKey) -> Self {
        match key {
            ArchiveMemoryKey::Keyfile { store_id } => Self::Keyfile {
                store_id: store_id.clone(),
            },
            ArchiveMemoryKey::Wrapped { epoch, .. } => Self::Wrapped { epoch: *epoch },
        }
    }
}

/// Where an importer found one live record's key material.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeySupply {
    /// The key is supplied and the record will open.
    Live,
    /// The key was destroyed by a forget or purge (D83); the record restores erased.
    Destroyed,
    /// Neither: the record would be written unreadable.
    Absent,
}

/// Collects live memory record ids and `memory-keys.jsonl` descriptors while an archive streams.
#[derive(Debug, Default)]
pub struct MemoryKeyCoverage {
    live: BTreeSet<String>,
    keys: BTreeMap<String, KeyDescriptor>,
}

impl MemoryKeyCoverage {
    /// An empty tracker.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Note one live memory record version (a record's versions may repeat its id).
    pub fn note_live(&mut self, id: &str) {
        if !self.live.contains(id) {
            self.live.insert(id.to_owned());
        }
    }

    /// Note one `memory-keys.jsonl` descriptor.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] when `id` already has a descriptor.
    pub fn note_key(&mut self, id: &str, key: &ArchiveMemoryKey) -> Result<()> {
        if self.keys.contains_key(id) {
            return Err(StoreError::invalid(format!(
                "memory-keys.jsonl names record `{id}` more than once"
            )));
        }
        self.keys.insert(id.to_owned(), KeyDescriptor::from(key));
        Ok(())
    }

    /// The descriptor `id` has so far, if any: an importer that opens records as the archive
    /// streams opens only those whose descriptor it can resolve (#4735).
    #[must_use]
    pub fn descriptor(&self, id: &str) -> Option<&KeyDescriptor> {
        self.keys.get(id)
    }

    /// Check coverage once every item has been seen.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the first live record with no descriptor, or else the
    /// first descriptor that names no live record.
    pub fn finish(self) -> Result<CoveredMemoryKeys> {
        if let Some(id) = self.live.iter().find(|id| !self.keys.contains_key(*id)) {
            return Err(StoreError::invalid(format!(
                "live memory record `{id}` has no descriptor in memory-keys.jsonl"
            )));
        }
        if let Some(id) = self.keys.keys().find(|id| !self.live.contains(*id)) {
            return Err(StoreError::invalid(format!(
                "memory-keys.jsonl names non-live memory record `{id}`"
            )));
        }
        Ok(CoveredMemoryKeys { keys: self.keys })
    }
}

/// Live memory records and their descriptors, one to one, after [`MemoryKeyCoverage::finish`].
#[derive(Debug, Default)]
pub struct CoveredMemoryKeys {
    keys: BTreeMap<String, KeyDescriptor>,
}

impl CoveredMemoryKeys {
    /// Whether the archive holds no live memory record.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    /// Each live record and its descriptor, in id order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &KeyDescriptor)> {
        self.keys.iter().map(|(id, key)| (id.as_str(), key))
    }

    /// Refuse unless every live record's key is supplied or destroyed (case b), asking `supply`
    /// where each record's key stands, in id order.
    ///
    /// # Errors
    /// The first error `supply` returns, or for the first [`KeySupply::Absent`] record:
    /// [`StoreError::KeyAbsent`] for a `keyfile` descriptor, [`StoreError::EpochMissing`] for a
    /// `wrapped` one.
    pub fn require_key_material(
        &self,
        mut supply: impl FnMut(&str, &KeyDescriptor) -> Result<KeySupply>,
    ) -> Result<()> {
        for (id, key) in self.iter() {
            if supply(id, key)? == KeySupply::Absent {
                return Err(match key {
                    KeyDescriptor::Keyfile { .. } => StoreError::KeyAbsent { id: id.to_owned() },
                    KeyDescriptor::Wrapped { epoch } => StoreError::EpochMissing { epoch: *epoch },
                });
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keyfile() -> ArchiveMemoryKey {
        ArchiveMemoryKey::Keyfile {
            store_id: "s1".into(),
        }
    }

    fn wrapped(epoch: u64) -> ArchiveMemoryKey {
        ArchiveMemoryKey::Wrapped {
            epoch,
            wrapped: "AA".into(),
        }
    }

    fn invalid(err: StoreError) -> String {
        match err {
            StoreError::Invalid(reason) => reason,
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn covered_in_any_order_passes() {
        let mut c = MemoryKeyCoverage::new();
        c.note_key("m2", &wrapped(3)).unwrap();
        c.note_live("m1");
        c.note_live("m1");
        c.note_key("m1", &keyfile()).unwrap();
        c.note_live("m2");
        let covered = c.finish().unwrap();
        let ids: Vec<&str> = covered.iter().map(|(id, _)| id).collect();
        assert_eq!(ids, ["m1", "m2"]);
        assert!(!covered.is_empty());
    }

    #[test]
    fn empty_archive_passes_and_needs_no_keys() {
        let covered = MemoryKeyCoverage::new().finish().unwrap();
        assert!(covered.is_empty());
        covered
            .require_key_material(|_, _| panic!("no record to ask about"))
            .unwrap();
    }

    #[test]
    fn a_second_descriptor_is_refused() {
        let mut c = MemoryKeyCoverage::new();
        c.note_key("m1", &keyfile()).unwrap();
        let err = c.note_key("m1", &wrapped(1)).unwrap_err();
        assert_eq!(
            invalid(err),
            "memory-keys.jsonl names record `m1` more than once"
        );
    }

    #[test]
    fn a_live_record_without_a_descriptor_is_refused() {
        let mut c = MemoryKeyCoverage::new();
        c.note_live("m1");
        c.note_live("m2");
        c.note_key("m1", &keyfile()).unwrap();
        assert_eq!(
            invalid(c.finish().unwrap_err()),
            "live memory record `m2` has no descriptor in memory-keys.jsonl"
        );
    }

    #[test]
    fn a_descriptor_for_no_live_record_is_refused() {
        let mut c = MemoryKeyCoverage::new();
        c.note_live("m1");
        c.note_key("m1", &keyfile()).unwrap();
        c.note_key("m9", &keyfile()).unwrap();
        assert_eq!(
            invalid(c.finish().unwrap_err()),
            "memory-keys.jsonl names non-live memory record `m9`"
        );
    }

    fn covered_pair() -> CoveredMemoryKeys {
        let mut c = MemoryKeyCoverage::new();
        for (id, key) in [("a", keyfile()), ("b", wrapped(7))] {
            c.note_live(id);
            c.note_key(id, &key).unwrap();
        }
        c.finish().unwrap()
    }

    #[test]
    fn supplied_or_destroyed_keys_pass() {
        covered_pair()
            .require_key_material(|id, _| {
                Ok(if id == "a" {
                    KeySupply::Live
                } else {
                    KeySupply::Destroyed
                })
            })
            .unwrap();
    }

    #[test]
    fn an_absent_keyfile_key_is_key_absent() {
        let err = covered_pair()
            .require_key_material(|id, _| {
                Ok(if id == "a" {
                    KeySupply::Absent
                } else {
                    KeySupply::Live
                })
            })
            .unwrap_err();
        assert!(matches!(err, StoreError::KeyAbsent { ref id } if id == "a"));
    }

    #[test]
    fn an_absent_wrapped_key_is_epoch_missing() {
        let err = covered_pair()
            .require_key_material(|id, _| {
                Ok(if id == "a" {
                    KeySupply::Live
                } else {
                    KeySupply::Absent
                })
            })
            .unwrap_err();
        assert!(matches!(err, StoreError::EpochMissing { epoch: 7 }));
    }
}
