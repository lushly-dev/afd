//! Canonical JSON row mirrors for schema v2 record-lane tables (phase 6 specification, section
//! 4.6): `doc_standing`, `record_lane`, `record_vectors`, `record_evidence`, `record_decisions`,
//! and `record_charges`.
//!
//! Every plain and lookup column on these tables is bound to its row's authenticated seal; any
//! tampering fails closed with [`StoreError::Corrupt`].

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;

use crate::seal::{LookupDomain, LookupKey, access_lookups, canonical_access_tokens, lookup_value};

fn verify_access_col(
    table: &str,
    lk: &LookupKey,
    mirror_tokens: &[String],
    row_access: &[Vec<u8>],
) -> Result<(), StoreError> {
    let canonical = canonical_access_tokens(mirror_tokens);
    let mut expected = access_lookups(lk, &canonical);
    expected.sort();
    let mut actual = row_access.to_vec();
    actual.sort();
    if actual != expected {
        return Err(StoreError::Corrupt(format!(
            "{table} row access column disagrees with sealed mirror"
        )));
    }
    Ok(())
}

/// Mirror for `<schema>.doc_standing` binding `id_lookup` to the plaintext document id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocStandingMirror {
    /// Plaintext document id.
    pub id: String,
}

impl DocStandingMirror {
    /// Verify `id_lookup` under `lk`.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any mismatch.
    pub fn verify(&self, lk: &LookupKey, id_lookup: &[u8]) -> Result<(), StoreError> {
        let expected = lookup_value(lk, LookupDomain::DocId, self.id.as_bytes());
        if id_lookup != expected.as_slice() {
            return Err(StoreError::Corrupt(
                "doc_standing id_lookup disagrees with sealed mirror".to_owned(),
            ));
        }
        Ok(())
    }
}

/// Plain and lookup columns of one `<schema>.record_lane` row passed to [`RecordLaneMirror::verify`].
#[derive(Debug, Clone, Copy)]
pub struct RecordLaneRowColumns<'a> {
    /// Surrogate lane id.
    pub lane: i64,
    /// Plugin namespace.
    pub ns: &'a str,
    /// Record kind.
    pub kind: &'a str,
    /// Lookup value of the record id.
    pub id_lookup: &'a [u8],
    /// Current record revision.
    pub rev: i64,
    /// First-put revision.
    pub created_rev: i64,
    /// First-put timestamp (Unix ms).
    pub created_at: i64,
    /// Latest update timestamp (Unix ms).
    pub updated_at: i64,
    /// Optional keyed match-digest lookup value.
    pub match_digest_lookup: Option<&'a [u8]>,
    /// Token count in text field 0.
    pub n0: i32,
    /// Token count in text field 1.
    pub n1: i32,
    /// Token count in text field 2.
    pub n2: i32,
    /// Token count in text field 3.
    pub n3: i32,
    /// Current affirmation decision sequence, if any.
    pub affirmed_seq: Option<i64>,
    /// Row access lookup values.
    pub access: &'a [Vec<u8>],
}

/// Mirror for `<schema>.record_lane` covering every plain and lookup column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordLaneMirror {
    /// Surrogate lane id.
    pub lane: i64,
    /// Plugin namespace.
    pub ns: String,
    /// Record kind.
    pub kind: String,
    /// Plaintext record id.
    pub id: String,
    /// Current record revision.
    pub rev: i64,
    /// First-put revision.
    pub created_rev: i64,
    /// First-put timestamp (Unix ms).
    pub created_at: i64,
    /// Latest update timestamp (Unix ms).
    pub updated_at: i64,
    /// Raw 32-byte normalised match digest, if the record has a match value.
    pub match_digest: Option<[u8; 32]>,
    /// Token count in text field 0.
    pub n0: i32,
    /// Token count in text field 1.
    pub n1: i32,
    /// Token count in text field 2.
    pub n2: i32,
    /// Token count in text field 3.
    pub n3: i32,
    /// Current affirmation decision sequence, if any.
    pub affirmed_seq: Option<i64>,
    /// Canonical plaintext access tokens.
    pub access: Vec<String>,
}

impl RecordLaneMirror {
    /// Verify every plain and lookup column of a `record_lane` row against this mirror.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any mismatch.
    pub fn verify(
        &self,
        lk: &LookupKey,
        cols: &RecordLaneRowColumns<'_>,
    ) -> Result<(), StoreError> {
        let expected_id = lookup_value(lk, LookupDomain::RecordId, self.id.as_bytes());
        let expected_digest = self
            .match_digest
            .as_ref()
            .map(|d| lookup_value(lk, LookupDomain::LaneMatchDigest, d));
        if cols.lane != self.lane
            || cols.ns != self.ns
            || cols.kind != self.kind
            || cols.id_lookup != expected_id.as_slice()
            || cols.rev != self.rev
            || cols.created_rev != self.created_rev
            || cols.created_at != self.created_at
            || cols.updated_at != self.updated_at
            || cols.match_digest_lookup != expected_digest.as_deref()
            || cols.n0 != self.n0
            || cols.n1 != self.n1
            || cols.n2 != self.n2
            || cols.n3 != self.n3
            || cols.affirmed_seq != self.affirmed_seq
        {
            return Err(StoreError::Corrupt(
                "record_lane row columns disagree with sealed mirror".to_owned(),
            ));
        }
        verify_access_col("record_lane", lk, &self.access, cols.access)
    }
}

/// Mirror for `<schema>.record_vectors` covering `(lane, model, dims, access)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordVectorMirror {
    /// Surrogate lane id.
    pub lane: i64,
    /// Embedding model identifier.
    pub model: String,
    /// Vector dimension count.
    pub dims: i32,
    /// Canonical plaintext access tokens.
    pub access: Vec<String>,
}

impl RecordVectorMirror {
    /// Verify `record_vectors` plain and access columns against this mirror.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any mismatch.
    pub fn verify(
        &self,
        lk: &LookupKey,
        lane: i64,
        model: &str,
        dims: i32,
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        if lane != self.lane || model != self.model || dims != self.dims {
            return Err(StoreError::Corrupt(
                "record_vectors row columns disagree with sealed mirror".to_owned(),
            ));
        }
        verify_access_col("record_vectors", lk, &self.access, access)
    }
}

/// Mirror for `<schema>.record_evidence` covering `(lane, doc, verbatim, access)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordEvidenceMirror {
    /// Surrogate lane id.
    pub lane: i64,
    /// Plaintext cited document id.
    pub doc: String,
    /// Whether the evidence claims verbatim match.
    pub verbatim: bool,
    /// Canonical plaintext access tokens.
    pub access: Vec<String>,
}

impl RecordEvidenceMirror {
    /// Verify `record_evidence` plain and lookup columns against this mirror.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any mismatch.
    pub fn verify(
        &self,
        lk: &LookupKey,
        lane: i64,
        doc_lookup: &[u8],
        verbatim: bool,
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        let expected_doc = lookup_value(lk, LookupDomain::DocId, self.doc.as_bytes());
        if lane != self.lane || doc_lookup != expected_doc.as_slice() || verbatim != self.verbatim {
            return Err(StoreError::Corrupt(
                "record_evidence row columns disagree with sealed mirror".to_owned(),
            ));
        }
        verify_access_col("record_evidence", lk, &self.access, access)
    }
}

/// Plain and lookup columns of one `<schema>.record_decisions` row passed to
/// [`RecordDecisionMirror::verify`].
#[derive(Debug, Clone, Copy)]
pub struct RecordDecisionRowColumns<'a> {
    /// Decision sequence number.
    pub seq: i64,
    /// Plugin namespace.
    pub ns: &'a str,
    /// Record kind.
    pub kind: &'a str,
    /// Record id lookup value.
    pub id_lookup: &'a [u8],
    /// Decision kind (`"affirm"` or `"withdraw"`).
    pub decision: &'a str,
    /// Principal lookup value.
    pub by_lookup: &'a [u8],
    /// Decision timestamp (Unix ms).
    pub at: i64,
    /// Optional trace id.
    pub trace_id: Option<&'a str>,
    /// Row access lookup values.
    pub access: &'a [Vec<u8>],
}

/// Mirror for `<schema>.record_decisions` covering every plain and lookup column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordDecisionMirror {
    /// Decision sequence number.
    pub seq: i64,
    /// Plugin namespace.
    pub ns: String,
    /// Record kind.
    pub kind: String,
    /// Plaintext record id.
    pub id: String,
    /// Decision kind (`"affirm"` or `"withdraw"`).
    pub decision: String,
    /// Plaintext deciding principal.
    pub by: String,
    /// Decision timestamp (Unix ms).
    pub at: i64,
    /// Optional trace id.
    pub trace_id: Option<String>,
    /// Canonical plaintext access tokens.
    pub access: Vec<String>,
}

impl RecordDecisionMirror {
    /// Verify `record_decisions` plain and lookup columns against this mirror.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any mismatch.
    pub fn verify(
        &self,
        lk: &LookupKey,
        cols: &RecordDecisionRowColumns<'_>,
    ) -> Result<(), StoreError> {
        let expected_id = lookup_value(lk, LookupDomain::RecordId, self.id.as_bytes());
        let expected_by = lookup_value(lk, LookupDomain::Owner, self.by.as_bytes());
        if cols.seq != self.seq
            || cols.ns != self.ns
            || cols.kind != self.kind
            || cols.id_lookup != expected_id.as_slice()
            || cols.decision != self.decision
            || cols.by_lookup != expected_by.as_slice()
            || cols.at != self.at
            || cols.trace_id != self.trace_id.as_deref()
        {
            return Err(StoreError::Corrupt(
                "record_decisions row columns disagree with sealed mirror".to_owned(),
            ));
        }
        verify_access_col("record_decisions", lk, &self.access, cols.access)
    }
}

/// Mirror for `<schema>.record_charges` covering `(lane, ns, kind, principal, postings)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordChargeMirror {
    /// Surrogate lane id.
    pub lane: i64,
    /// Plugin namespace.
    pub ns: String,
    /// Record kind.
    pub kind: String,
    /// Plaintext charged principal.
    pub principal: String,
    /// Number of postings charged to `principal` for this lane.
    pub postings: i64,
}

impl RecordChargeMirror {
    /// Verify `record_charges` plain and lookup columns against this mirror.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any mismatch.
    pub fn verify(
        &self,
        lk: &LookupKey,
        lane: i64,
        ns: &str,
        kind: &str,
        principal_lookup: &[u8],
        postings: i64,
    ) -> Result<(), StoreError> {
        let expected_principal = lookup_value(lk, LookupDomain::Owner, self.principal.as_bytes());
        if lane != self.lane
            || ns != self.ns
            || kind != self.kind
            || principal_lookup != expected_principal.as_slice()
            || postings != self.postings
        {
            return Err(StoreError::Corrupt(
                "record_charges row columns disagree with sealed mirror".to_owned(),
            ));
        }
        Ok(())
    }
}
