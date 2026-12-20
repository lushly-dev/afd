//! The later copies of a live record's record-level sealed parts (#5424).
//!
//! An archive repeats a record's `sealed.body`, and at AD v2 its `sealed.recordMirror`, on each of
//! its versions. The importer stores the first version's copy, which it authenticates as it binds
//! the record's key. Each later copy must open under that key too, or the archive is damaged and
//! refused with `SealInvalid` (#4735's decision). Its bytes may differ from the first's: a restore
//! or a move reseals every version on its own (`reseal_archived_memory_v1_to_v2`). Equal bytes are
//! only a shortcut, since what they repeat is already authenticated.
//!
//! A copy that opens and says something else than the first is not refused here: the first stays
//! the one stored, as before.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use umbel_store::StoreError;
use umbel_store::archive::{base64url_decode, base64url_encode};
use zeroize::Zeroizing;

use crate::mirrors::MemoryRecordMirror;
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, MemoryAad, MemorySealPart, open_memory_part,
    open_mirror,
};

/// Where a staged version row keeps its differing copies until its record's key arrives.
const BODY_COPY: &str = "_archivedBodyCopy";
const RECORD_MIRROR_COPY: &str = "_archivedRecordMirrorCopy";

/// One archived version's copy of its record's `body` and, at AD v2, its `recordMirror`.
pub(crate) struct RecordCopy {
    aad_version: i16,
    body: Vec<u8>,
    record_mirror: Option<Vec<u8>>,
}

impl RecordCopy {
    /// An AD v1 body is bound to no mirror, so none is kept for it.
    pub(crate) fn new(aad_version: i16, body: Vec<u8>, record_mirror: Option<Vec<u8>>) -> Self {
        Self {
            aad_version,
            body,
            record_mirror: record_mirror.filter(|_| aad_version != AAD_VERSION_V1),
        }
    }

    /// A digest of the copy's bytes, which the importer keeps of each record's first copy.
    pub(crate) fn digest(&self) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(self.aad_version.to_be_bytes());
        // A digest of each part, so no two pairs run together into the same bytes.
        hasher.update(Sha256::digest(&self.body));
        if let Some(mirror) = &self.record_mirror {
            hasher.update(Sha256::digest(mirror));
        }
        hasher.finalize().into()
    }

    /// Open the copy under its record's key `rk` and read its plaintext as a read does.
    ///
    /// # Errors
    /// [`StoreError::SealInvalid`] when either part does not open, or the mirror is missing.
    pub(crate) fn authenticate(
        &self,
        rk: &DataKey,
        space_id: &str,
        id: &str,
        owner: &str,
    ) -> Result<(), StoreError> {
        let invalid = || StoreError::SealInvalid { id: id.to_owned() };
        let mirror_sha256 = if self.aad_version == AAD_VERSION_V1 {
            None
        } else {
            let blob = self.record_mirror.as_deref().ok_or_else(invalid)?;
            let (_, sha) = open_mirror::<MemoryRecordMirror>(
                rk,
                space_id,
                "memory_records",
                AAD_VERSION_V2,
                blob,
            )
            .map_err(|_| invalid())?;
            Some(sha)
        };
        let plain = Zeroizing::new(
            open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: self.aad_version,
                    space_id,
                    record_id: id,
                    owner,
                    part: MemorySealPart::Body,
                    mirror_sha256: mirror_sha256.as_ref(),
                },
                &self.body,
            )
            .map_err(|_| invalid())?,
        );
        super::codec::parse_body_plain(id, &plain)?;
        Ok(())
    }

    /// Keep the copy in a staged version row's pending mirror, sealed under the epoch key.
    pub(crate) fn stage(&self, meta: &mut Map<String, Value>) {
        let blob = |bytes: &[u8]| Value::String(base64url_encode(bytes));
        meta.insert(BODY_COPY.to_owned(), blob(&self.body));
        if let Some(mirror) = &self.record_mirror {
            meta.insert(RECORD_MIRROR_COPY.to_owned(), blob(mirror));
        }
    }

    /// Take the copy [`Self::stage`] kept out of `meta`, so a bound row holds none of it.
    pub(crate) fn take(
        aad_version: i16,
        meta: &mut Map<String, Value>,
    ) -> Result<Option<Self>, StoreError> {
        let mut blob = |key: &str| {
            meta.remove(key)
                .and_then(|v| v.as_str().map(base64url_decode))
                .transpose()
        };
        let (body, record_mirror) = (blob(BODY_COPY)?, blob(RECORD_MIRROR_COPY)?);
        Ok(body.map(|body| Self::new(aad_version, body, record_mirror)))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn a_staged_copy_comes_back_whole_and_leaves_nothing_in_the_row() {
        for (aad, kept_mirror) in [(AAD_VERSION_V1, false), (AAD_VERSION_V2, true)] {
            let copy = RecordCopy::new(aad, vec![1, 2, 3], Some(vec![4, 5]));
            let mut meta = Map::from_iter([("_v1Envelope".to_owned(), Value::Bool(true))]);
            let before = meta.clone();
            copy.stage(&mut meta);
            assert_ne!(meta, before);
            let taken = RecordCopy::take(aad, &mut meta).unwrap().unwrap();
            assert_eq!(taken.digest(), copy.digest());
            assert_eq!(taken.record_mirror.is_some(), kept_mirror);
            assert_eq!(meta, before);
            assert!(RecordCopy::take(aad, &mut meta).unwrap().is_none());
        }
    }

    #[test]
    fn the_digest_tells_every_part_apart() {
        let copy = |aad, body: &[u8], mirror: Option<&[u8]>| {
            RecordCopy::new(aad, body.to_vec(), mirror.map(<[u8]>::to_vec)).digest()
        };
        let base = copy(AAD_VERSION_V2, b"body", Some(b"mirror"));
        assert_eq!(base, copy(AAD_VERSION_V2, b"body", Some(b"mirror")));
        assert_ne!(base, copy(AAD_VERSION_V2, b"bodx", Some(b"mirror")));
        assert_ne!(base, copy(AAD_VERSION_V2, b"body", Some(b"mirrox")));
        assert_ne!(base, copy(AAD_VERSION_V2, b"bodym", Some(b"irror")));
        assert_ne!(base, copy(AAD_VERSION_V2, b"body", None));
        assert_ne!(base, copy(AAD_VERSION_V1, b"body", Some(b"mirror")));
    }
}
