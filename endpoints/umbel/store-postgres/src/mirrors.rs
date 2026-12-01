//! Canonical JSON row mirrors and tamper verification for every PostgreSQL table (phase 6
//! specification, sections 4.6 and 4.9; D137).
//!
//! Every row's seal carries a mirror of its plain and lookup-bearing columns as plaintext. On
//! read (and during epoch rotation), opening the mirror recomputes every lookup value under the
//! row's epoch and compares every column with the mirror; any discrepancy fails closed with
//! [`StoreError::Corrupt`].

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;

use crate::seal::{
    LookupDomain, LookupKey, PartitionLookupKey, access_lookups, canonical_access_tokens,
    derive_partition_lookup_key, lookup_value, partition_id_lookup, partition_lookup_value,
};

/// Compare two lookup-value slices as multisets (sorted byte-for-byte) so added, removed,
/// duplicated or replaced tokens always fail closed.
fn verify_lookup_set(
    label: &str,
    expected: &[Vec<u8>],
    observed: &[Vec<u8>],
) -> Result<(), StoreError> {
    if expected.len() != observed.len() {
        return Err(StoreError::Corrupt(format!(
            "row mirror mismatch on {label}: length expected {} got {}",
            expected.len(),
            observed.len()
        )));
    }
    let mut exp = expected.to_vec();
    let mut obs = observed.to_vec();
    exp.sort();
    obs.sort();
    if exp != obs {
        return Err(StoreError::Corrupt(format!(
            "row mirror mismatch on {label}: lookup set disagrees"
        )));
    }
    Ok(())
}

fn verify_bytes(label: &str, expected: &[u8], observed: &[u8]) -> Result<(), StoreError> {
    if expected != observed {
        return Err(StoreError::Corrupt(format!(
            "row mirror mismatch on {label}"
        )));
    }
    Ok(())
}

fn verify_opt_bytes(
    label: &str,
    expected: Option<&[u8]>,
    observed: Option<&[u8]>,
) -> Result<(), StoreError> {
    if expected != observed {
        return Err(StoreError::Corrupt(format!(
            "row mirror mismatch on {label}"
        )));
    }
    Ok(())
}

fn verify_eq<T: PartialEq>(label: &str, expected: &T, observed: &T) -> Result<(), StoreError> {
    if expected != observed {
        return Err(StoreError::Corrupt(format!(
            "row mirror mismatch on {label}"
        )));
    }
    Ok(())
}

/// Helper to build a deterministic `wrapped_key` PK binding from composite bytea/text key parts.
#[must_use]
pub fn composite_row_pk(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts {
        let len = u32::try_from(part.len()).unwrap_or(u32::MAX);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(part);
    }
    out
}

/// Canonical row mirror for `<schema>.documents`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMirror {
    /// Plaintext document id.
    pub id: String,
    /// Document revision.
    pub rev: i64,
    /// Collection name.
    pub collection: String,
    /// Document type (`doc_type`).
    pub doc_type: String,
    /// Document status.
    pub status: String,
    /// Sensitivity label.
    pub sensitivity: String,
    /// Document flags bitmask.
    pub flags: i32,
    /// Padded byte size of `sealed_body`.
    pub padded_size: i64,
    /// Updated timestamp in epoch milliseconds.
    pub updated_at: i64,
    /// Writing trace id, if any.
    pub trace_id: Option<String>,
    /// Canonical access tokens (sorted, deduplicated).
    pub access: Vec<String>,
}

/// Plain and lookup columns read from `<schema>.documents` for mirror verification.
#[derive(Debug, Clone, Copy)]
pub struct DocumentRowColumns<'a> {
    /// `id_lookup`.
    pub id_lookup: &'a [u8],
    /// `rev`.
    pub rev: i64,
    /// `collection`.
    pub collection: &'a str,
    /// `doc_type`.
    pub doc_type: &'a str,
    /// `status`.
    pub status: &'a str,
    /// `sensitivity`.
    pub sensitivity: &'a str,
    /// `flags`.
    pub flags: i32,
    /// `padded_size`.
    pub padded_size: i64,
    /// `updated_at`.
    pub updated_at: i64,
    /// `trace_id`.
    pub trace_id: Option<&'a str>,
    /// `access`.
    pub access: &'a [Vec<u8>],
}

impl DocumentMirror {
    /// Verify every plain and lookup column of a `documents` row against this mirror.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(&self, lk: &LookupKey, cols: &DocumentRowColumns<'_>) -> Result<(), StoreError> {
        let exp_id = lookup_value(lk, LookupDomain::DocId, self.id.as_bytes());
        verify_bytes("documents.id_lookup", &exp_id, cols.id_lookup)?;
        verify_eq("documents.rev", &self.rev, &cols.rev)?;
        verify_eq(
            "documents.collection",
            &self.collection.as_str(),
            &cols.collection,
        )?;
        verify_eq(
            "documents.doc_type",
            &self.doc_type.as_str(),
            &cols.doc_type,
        )?;
        verify_eq("documents.status", &self.status.as_str(), &cols.status)?;
        verify_eq(
            "documents.sensitivity",
            &self.sensitivity.as_str(),
            &cols.sensitivity,
        )?;
        verify_eq("documents.flags", &self.flags, &cols.flags)?;
        verify_eq(
            "documents.padded_size",
            &self.padded_size,
            &cols.padded_size,
        )?;
        verify_eq("documents.updated_at", &self.updated_at, &cols.updated_at)?;
        verify_eq(
            "documents.trace_id",
            &self.trace_id.as_deref(),
            &cols.trace_id,
        )?;
        let exp_access = access_lookups(lk, &self.access);
        verify_lookup_set("documents.access", &exp_access, cols.access)?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.records`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordMirror {
    /// Plugin namespace (`ns`).
    pub ns: String,
    /// Record kind.
    pub kind: String,
    /// Plaintext record id.
    pub id: String,
    /// Revision.
    pub rev: i64,
    /// Updated timestamp in epoch milliseconds.
    pub updated_at: i64,
    /// Writing trace id, if any.
    pub trace_id: Option<String>,
    /// Canonical access tokens.
    pub access: Vec<String>,
}

/// Plain and lookup columns read from `<schema>.records`.
#[derive(Debug, Clone, Copy)]
pub struct RecordRowColumns<'a> {
    /// `ns`.
    pub ns: &'a str,
    /// `kind`.
    pub kind: &'a str,
    /// `id_lookup`.
    pub id_lookup: &'a [u8],
    /// `rev`.
    pub rev: i64,
    /// `updated_at`.
    pub updated_at: i64,
    /// `trace_id`.
    pub trace_id: Option<&'a str>,
    /// `access`.
    pub access: &'a [Vec<u8>],
}

impl RecordMirror {
    /// Verify every plain and lookup column of a `records` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(&self, lk: &LookupKey, cols: &RecordRowColumns<'_>) -> Result<(), StoreError> {
        verify_eq("records.ns", &self.ns.as_str(), &cols.ns)?;
        verify_eq("records.kind", &self.kind.as_str(), &cols.kind)?;
        let exp_id = lookup_value(lk, LookupDomain::RecordId, self.id.as_bytes());
        verify_bytes("records.id_lookup", &exp_id, cols.id_lookup)?;
        verify_eq("records.rev", &self.rev, &cols.rev)?;
        verify_eq("records.updated_at", &self.updated_at, &cols.updated_at)?;
        verify_eq(
            "records.trace_id",
            &self.trace_id.as_deref(),
            &cols.trace_id,
        )?;
        let exp_access = access_lookups(lk, &self.access);
        verify_lookup_set("records.access", &exp_access, cols.access)?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.changes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeMirror {
    /// Change revision.
    pub rev: i64,
    /// Change kind.
    pub kind: String,
    /// Plaintext target id.
    pub target: String,
    /// Writing trace id, if any.
    pub trace_id: Option<String>,
    /// Change timestamp in epoch milliseconds.
    pub at: i64,
    /// Canonical access tokens.
    pub access: Vec<String>,
}

/// Plain and lookup columns read from `<schema>.changes`.
#[derive(Debug, Clone, Copy)]
pub struct ChangeRowColumns<'a> {
    /// `rev`.
    pub rev: i64,
    /// `kind`.
    pub kind: &'a str,
    /// `target_lookup`.
    pub target_lookup: &'a [u8],
    /// `trace_id`.
    pub trace_id: Option<&'a str>,
    /// `at`.
    pub at: i64,
    /// `access`.
    pub access: &'a [Vec<u8>],
}

impl ChangeMirror {
    /// Verify every plain and lookup column of a `changes` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(&self, lk: &LookupKey, cols: &ChangeRowColumns<'_>) -> Result<(), StoreError> {
        verify_eq("changes.rev", &self.rev, &cols.rev)?;
        verify_eq("changes.kind", &self.kind.as_str(), &cols.kind)?;
        let exp_target = lookup_value(lk, LookupDomain::ChangeTarget, self.target.as_bytes());
        verify_bytes("changes.target_lookup", &exp_target, cols.target_lookup)?;
        verify_eq(
            "changes.trace_id",
            &self.trace_id.as_deref(),
            &cols.trace_id,
        )?;
        verify_eq("changes.at", &self.at, &cols.at)?;
        let exp_access = access_lookups(lk, &self.access);
        verify_lookup_set("changes.access", &exp_access, cols.access)?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.graph_nodes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNodeMirror {
    /// Origin document id.
    pub origin: String,
    /// Node id.
    pub node: String,
    /// Node kind.
    pub kind: String,
    /// Canonical access tokens.
    pub access: Vec<String>,
}

impl GraphNodeMirror {
    /// Verify every plain and lookup column of a `graph_nodes` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        origin_lookup: &[u8],
        node_lookup: &[u8],
        kind: &str,
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        verify_bytes(
            "graph_nodes.origin_lookup",
            &lookup_value(lk, LookupDomain::GraphOrigin, self.origin.as_bytes()),
            origin_lookup,
        )?;
        verify_bytes(
            "graph_nodes.node_lookup",
            &lookup_value(lk, LookupDomain::GraphNode, self.node.as_bytes()),
            node_lookup,
        )?;
        verify_eq("graph_nodes.kind", &self.kind.as_str(), &kind)?;
        verify_lookup_set(
            "graph_nodes.access",
            &access_lookups(lk, &self.access),
            access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.graph_edges`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdgeMirror {
    /// Origin document id.
    pub origin: String,
    /// Source node id.
    pub from: String,
    /// Target node id.
    pub to: String,
    /// Edge kind.
    pub kind: String,
    /// Edge weight.
    pub weight: i64,
    /// Canonical access tokens.
    pub access: Vec<String>,
}

impl GraphEdgeMirror {
    /// Verify every plain and lookup column of a `graph_edges` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    #[allow(clippy::too_many_arguments)]
    pub fn verify(
        &self,
        lk: &LookupKey,
        origin_lookup: &[u8],
        from_lookup: &[u8],
        to_lookup: &[u8],
        kind: &str,
        weight: i64,
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        verify_bytes(
            "graph_edges.origin_lookup",
            &lookup_value(lk, LookupDomain::GraphOrigin, self.origin.as_bytes()),
            origin_lookup,
        )?;
        verify_bytes(
            "graph_edges.from_lookup",
            &lookup_value(lk, LookupDomain::GraphNode, self.from.as_bytes()),
            from_lookup,
        )?;
        verify_bytes(
            "graph_edges.to_lookup",
            &lookup_value(lk, LookupDomain::GraphNode, self.to.as_bytes()),
            to_lookup,
        )?;
        verify_eq("graph_edges.kind", &self.kind.as_str(), &kind)?;
        verify_eq("graph_edges.weight", &self.weight, &weight)?;
        verify_lookup_set(
            "graph_edges.access",
            &access_lookups(lk, &self.access),
            access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.index_atomic`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexAtomicMirror {
    /// Atomic file name (e.g. `meta.json`, `.managed.json`).
    pub name: String,
    /// Index commit generation.
    pub generation: i64,
}

impl IndexAtomicMirror {
    /// Verify every plain and lookup column of an `index_atomic` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        name_lookup: &[u8],
        generation: i64,
    ) -> Result<(), StoreError> {
        verify_bytes(
            "index_atomic.name_lookup",
            &lookup_value(lk, LookupDomain::IndexFile, self.name.as_bytes()),
            name_lookup,
        )?;
        verify_eq("index_atomic.generation", &self.generation, &generation)?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.index_files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexFileMirror {
    /// Segment file name.
    pub name: String,
    /// Plaintext byte size.
    pub size_bytes: i64,
    /// Number of 1 MiB chunks in `index_chunks`.
    pub chunk_count: i32,
    /// Deferred deletion timestamp, if marked deleted.
    pub deleted_at: Option<i64>,
}

impl IndexFileMirror {
    /// Verify every plain and lookup column of an `index_files` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        name_lookup: &[u8],
        size_bytes: i64,
        chunk_count: i32,
        deleted_at: Option<i64>,
    ) -> Result<(), StoreError> {
        verify_bytes(
            "index_files.name_lookup",
            &lookup_value(lk, LookupDomain::IndexFile, self.name.as_bytes()),
            name_lookup,
        )?;
        verify_eq("index_files.size_bytes", &self.size_bytes, &size_bytes)?;
        verify_eq("index_files.chunk_count", &self.chunk_count, &chunk_count)?;
        verify_eq("index_files.deleted_at", &self.deleted_at, &deleted_at)?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_partitions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPartitionMirror {
    /// Canonical access tokens defining this partition.
    pub access: Vec<String>,
}

impl MemoryPartitionMirror {
    /// Verify `partition_id` and `access` of a `memory_partitions` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        partition_id: &[u8],
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        verify_bytes(
            "memory_partitions.partition_id",
            &partition_id_lookup(lk, &self.access),
            partition_id,
        )?;
        verify_lookup_set(
            "memory_partitions.access",
            &access_lookups(lk, &self.access),
            access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_keys`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryKeyMirror {
    /// Memory record id.
    pub record_id: String,
    /// Canonical access tokens.
    pub access: Vec<String>,
}

impl MemoryKeyMirror {
    /// Verify `record_lookup`, `partition_id` and `access` of a `memory_keys` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        record_lookup: &[u8],
        partition_id: &[u8],
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        verify_bytes(
            "memory_keys.record_lookup",
            &lookup_value(lk, LookupDomain::MemoryRecord, self.record_id.as_bytes()),
            record_lookup,
        )?;
        verify_bytes(
            "memory_keys.partition_id",
            &partition_id_lookup(lk, &self.access),
            partition_id,
        )?;
        verify_lookup_set(
            "memory_keys.access",
            &access_lookups(lk, &self.access),
            access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_records` (sections 4.6 and 4.9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecordMirror {
    /// Memory record id.
    pub record_id: String,
    /// Memory class (`episodic`, `semantic`, `procedural`, etc.).
    pub class: String,
    /// Owner principal.
    pub owner: String,
    /// Scope `project`.
    pub project: Option<String>,
    /// Scope `agent_id`.
    pub agent_id: Option<String>,
    /// Scope `agent`.
    pub agent: Option<String>,
    /// Scope `session`.
    pub session: Option<String>,
    /// Scope `capture_key`.
    pub capture_key: Option<String>,
    /// Content hash.
    pub content_hash: Option<String>,
    /// Tags.
    pub tags: Vec<String>,
    /// Flags bitmask.
    pub flags: i32,
    /// Flagged boolean.
    pub flagged: bool,
    /// Expiry timestamp in epoch milliseconds.
    pub expires_at: i64,
    /// Created memory revision.
    pub created_rev: i64,
    /// Stored byte count.
    pub stored_bytes: i64,
    /// Sensitivity label.
    pub sensitivity: String,
    /// Associated-data version (`1` or `2`).
    pub aad_version: i16,
    /// Canonical access tokens.
    pub access: Vec<String>,
    /// Sealed record metadata (`agent`, `supersedes`, `observations`) not indexed in plain
    /// columns, kept inside the record-key-sealed mirror so `sealed_record` stays pure D82 body
    /// ciphertext across both AD v1 and AD v2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
}

/// Plain and lookup columns read from `<schema>.memory_records`.
#[derive(Debug, Clone, Copy)]
pub struct MemoryRecordRowColumns<'a> {
    /// `record_lookup`.
    pub record_lookup: &'a [u8],
    /// `partition_id`.
    pub partition_id: &'a [u8],
    /// `class`.
    pub class: &'a str,
    /// `owner_lookup`.
    pub owner_lookup: &'a [u8],
    /// `project_lookup`.
    pub project_lookup: Option<&'a [u8]>,
    /// `agent_id_lookup`.
    pub agent_id_lookup: Option<&'a [u8]>,
    /// `agent_lookup`.
    pub agent_lookup: Option<&'a [u8]>,
    /// `session_lookup`.
    pub session_lookup: Option<&'a [u8]>,
    /// `capture_key_lookup`.
    pub capture_key_lookup: Option<&'a [u8]>,
    /// `content_hash_lookup`.
    pub content_hash_lookup: Option<&'a [u8]>,
    /// `tags`.
    pub tags: &'a [Vec<u8>],
    /// `flags`.
    pub flags: i32,
    /// `flagged`.
    pub flagged: bool,
    /// `expires_at`.
    pub expires_at: i64,
    /// `created_rev`.
    pub created_rev: i64,
    /// `stored_bytes`.
    pub stored_bytes: i64,
    /// `sensitivity`.
    pub sensitivity: &'a str,
    /// `aad_version`.
    pub aad_version: i16,
    /// `access`.
    pub access: &'a [Vec<u8>],
}

impl MemoryRecordMirror {
    /// Derive the partition lookup key for this record under `lk`.
    #[must_use]
    pub fn partition_key(&self, lk: &LookupKey) -> PartitionLookupKey {
        derive_partition_lookup_key(lk, &self.access)
    }

    /// Verify every plain, space-lookup and partition-lookup column of a `memory_records` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        cols: &MemoryRecordRowColumns<'_>,
    ) -> Result<(), StoreError> {
        let pk = self.partition_key(lk);
        verify_bytes(
            "memory_records.record_lookup",
            &lookup_value(lk, LookupDomain::MemoryRecord, self.record_id.as_bytes()),
            cols.record_lookup,
        )?;
        verify_bytes(
            "memory_records.partition_id",
            &partition_id_lookup(lk, &self.access),
            cols.partition_id,
        )?;
        verify_eq("memory_records.class", &self.class.as_str(), &cols.class)?;
        verify_bytes(
            "memory_records.owner_lookup",
            &lookup_value(lk, LookupDomain::Owner, self.owner.as_bytes()),
            cols.owner_lookup,
        )?;
        verify_opt_bytes(
            "memory_records.project_lookup",
            self.project
                .as_deref()
                .map(|v| {
                    partition_lookup_value(&pk, LookupDomain::MemoryScopeProject, v.as_bytes())
                })
                .as_deref(),
            cols.project_lookup,
        )?;
        verify_opt_bytes(
            "memory_records.agent_id_lookup",
            self.agent_id
                .as_deref()
                .map(|v| {
                    partition_lookup_value(&pk, LookupDomain::MemoryScopeAgentId, v.as_bytes())
                })
                .as_deref(),
            cols.agent_id_lookup,
        )?;
        verify_opt_bytes(
            "memory_records.agent_lookup",
            self.agent
                .as_deref()
                .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryScopeAgent, v.as_bytes()))
                .as_deref(),
            cols.agent_lookup,
        )?;
        verify_opt_bytes(
            "memory_records.session_lookup",
            self.session
                .as_deref()
                .map(|v| {
                    partition_lookup_value(&pk, LookupDomain::MemoryScopeSession, v.as_bytes())
                })
                .as_deref(),
            cols.session_lookup,
        )?;
        verify_opt_bytes(
            "memory_records.capture_key_lookup",
            self.capture_key
                .as_deref()
                .map(|v| {
                    partition_lookup_value(&pk, LookupDomain::MemoryScopeCaptureKey, v.as_bytes())
                })
                .as_deref(),
            cols.capture_key_lookup,
        )?;
        verify_opt_bytes(
            "memory_records.content_hash_lookup",
            self.content_hash
                .as_deref()
                .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryContentHash, v.as_bytes()))
                .as_deref(),
            cols.content_hash_lookup,
        )?;
        let exp_tags: Vec<Vec<u8>> = canonical_access_tokens(&self.tags)
            .iter()
            .map(|t| partition_lookup_value(&pk, LookupDomain::MemoryTag, t.as_bytes()))
            .collect();
        verify_lookup_set("memory_records.tags", &exp_tags, cols.tags)?;
        verify_eq("memory_records.flags", &self.flags, &cols.flags)?;
        verify_eq("memory_records.flagged", &self.flagged, &cols.flagged)?;
        verify_eq(
            "memory_records.expires_at",
            &self.expires_at,
            &cols.expires_at,
        )?;
        verify_eq(
            "memory_records.created_rev",
            &self.created_rev,
            &cols.created_rev,
        )?;
        verify_eq(
            "memory_records.stored_bytes",
            &self.stored_bytes,
            &cols.stored_bytes,
        )?;
        verify_eq(
            "memory_records.sensitivity",
            &self.sensitivity.as_str(),
            &cols.sensitivity,
        )?;
        verify_eq(
            "memory_records.aad_version",
            &self.aad_version,
            &cols.aad_version,
        )?;
        verify_lookup_set(
            "memory_records.access",
            &access_lookups(lk, &self.access),
            cols.access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_versions` (sections 4.6 and 4.9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryVersionMirror {
    /// Memory record id.
    pub record_id: String,
    /// Record version number.
    pub record_version: i64,
    /// Bitemporal `valid_from`.
    pub valid_from: i64,
    /// Bitemporal `valid_until`.
    pub valid_until: Option<i64>,
    /// Bitemporal `recorded_at`.
    pub recorded_at: i64,
    /// Bitemporal `recorded_until`.
    pub recorded_until: Option<i64>,
    /// Authority label.
    pub authority: String,
    /// Invalidation timestamp (`inv_at`), if invalidated.
    pub inv_at: Option<i64>,
    /// Subject token count.
    pub subject_tokens: i32,
    /// Tags token count.
    pub tags_tokens: i32,
    /// Text token count.
    pub text_tokens: i32,
    /// Associated-data version.
    pub aad_version: i16,
    /// Canonical access tokens.
    pub access: Vec<String>,
    /// Sealed version metadata (`envelope`, `invBy`, `invReason`, `supersededBy`) not indexed in
    /// plain columns, kept inside the record-key-sealed mirror so `sealed_version` stays pure D82
    /// version ciphertext across both AD v1 and AD v2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
}

/// Plain and lookup columns read from `<schema>.memory_versions`.
#[derive(Debug, Clone, Copy)]
pub struct MemoryVersionRowColumns<'a> {
    /// `record_lookup`.
    pub record_lookup: &'a [u8],
    /// `record_version`.
    pub record_version: i64,
    /// `partition_id`.
    pub partition_id: &'a [u8],
    /// `valid_from`.
    pub valid_from: i64,
    /// `valid_until`.
    pub valid_until: Option<i64>,
    /// `recorded_at`.
    pub recorded_at: i64,
    /// `recorded_until`.
    pub recorded_until: Option<i64>,
    /// `authority`.
    pub authority: &'a str,
    /// `inv_at`.
    pub inv_at: Option<i64>,
    /// `subject_tokens`.
    pub subject_tokens: i32,
    /// `tags_tokens`.
    pub tags_tokens: i32,
    /// `text_tokens`.
    pub text_tokens: i32,
    /// `aad_version`.
    pub aad_version: i16,
    /// `access`.
    pub access: &'a [Vec<u8>],
}

impl MemoryVersionMirror {
    /// Verify every plain and lookup column of a `memory_versions` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        cols: &MemoryVersionRowColumns<'_>,
    ) -> Result<(), StoreError> {
        verify_bytes(
            "memory_versions.record_lookup",
            &lookup_value(lk, LookupDomain::MemoryRecord, self.record_id.as_bytes()),
            cols.record_lookup,
        )?;
        verify_eq(
            "memory_versions.record_version",
            &self.record_version,
            &cols.record_version,
        )?;
        verify_bytes(
            "memory_versions.partition_id",
            &partition_id_lookup(lk, &self.access),
            cols.partition_id,
        )?;
        verify_eq(
            "memory_versions.valid_from",
            &self.valid_from,
            &cols.valid_from,
        )?;
        verify_eq(
            "memory_versions.valid_until",
            &self.valid_until,
            &cols.valid_until,
        )?;
        verify_eq(
            "memory_versions.recorded_at",
            &self.recorded_at,
            &cols.recorded_at,
        )?;
        verify_eq(
            "memory_versions.recorded_until",
            &self.recorded_until,
            &cols.recorded_until,
        )?;
        verify_eq(
            "memory_versions.authority",
            &self.authority.as_str(),
            &cols.authority,
        )?;
        verify_eq("memory_versions.inv_at", &self.inv_at, &cols.inv_at)?;
        verify_eq(
            "memory_versions.subject_tokens",
            &self.subject_tokens,
            &cols.subject_tokens,
        )?;
        verify_eq(
            "memory_versions.tags_tokens",
            &self.tags_tokens,
            &cols.tags_tokens,
        )?;
        verify_eq(
            "memory_versions.text_tokens",
            &self.text_tokens,
            &cols.text_tokens,
        )?;
        verify_eq(
            "memory_versions.aad_version",
            &self.aad_version,
            &cols.aad_version,
        )?;
        verify_lookup_set(
            "memory_versions.access",
            &access_lookups(lk, &self.access),
            cols.access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_changes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryChangeMirror {
    /// Memory change revision.
    pub rev: i64,
    /// Memory change kind.
    pub kind: String,
    /// Record id.
    pub record_id: String,
    /// Record version.
    pub record_version: i64,
    /// Owner principal.
    pub owner: String,
    /// Trace id.
    pub trace_id: Option<String>,
    /// Timestamp in epoch milliseconds.
    pub at: i64,
    /// Byte size.
    pub bytes: i64,
    /// Canonical access tokens.
    pub access: Vec<String>,
}

impl MemoryChangeMirror {
    /// Verify every plain and lookup column of a `memory_changes` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    #[allow(clippy::too_many_arguments)]
    pub fn verify(
        &self,
        lk: &LookupKey,
        rev: i64,
        kind: &str,
        record_lookup: &[u8],
        record_version: i64,
        owner_lookup: &[u8],
        trace_id: Option<&str>,
        at: i64,
        bytes: i64,
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        verify_eq("memory_changes.rev", &self.rev, &rev)?;
        verify_eq("memory_changes.kind", &self.kind.as_str(), &kind)?;
        verify_bytes(
            "memory_changes.record_lookup",
            &lookup_value(lk, LookupDomain::MemoryRecord, self.record_id.as_bytes()),
            record_lookup,
        )?;
        verify_eq(
            "memory_changes.record_version",
            &self.record_version,
            &record_version,
        )?;
        verify_bytes(
            "memory_changes.owner_lookup",
            &lookup_value(lk, LookupDomain::Owner, self.owner.as_bytes()),
            owner_lookup,
        )?;
        verify_eq(
            "memory_changes.trace_id",
            &self.trace_id.as_deref(),
            &trace_id,
        )?;
        verify_eq("memory_changes.at", &self.at, &at)?;
        verify_eq("memory_changes.bytes", &self.bytes, &bytes)?;
        verify_lookup_set(
            "memory_changes.access",
            &access_lookups(lk, &self.access),
            access,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_markers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMarkerMirror {
    /// Record id.
    pub record_id: String,
    /// Marker kind.
    pub kind: String,
    /// Created timestamp in epoch milliseconds.
    pub created_at: i64,
    /// Trace id.
    pub trace_id: Option<String>,
}

impl MemoryMarkerMirror {
    /// Verify a `memory_markers` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        record_lookup: &[u8],
        kind: &str,
        created_at: i64,
        trace_id: Option<&str>,
    ) -> Result<(), StoreError> {
        verify_bytes(
            "memory_markers.record_lookup",
            &lookup_value(lk, LookupDomain::MemoryRecord, self.record_id.as_bytes()),
            record_lookup,
        )?;
        verify_eq("memory_markers.kind", &self.kind.as_str(), &kind)?;
        verify_eq("memory_markers.created_at", &self.created_at, &created_at)?;
        verify_eq(
            "memory_markers.trace_id",
            &self.trace_id.as_deref(),
            &trace_id,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_erase_requests`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEraseRequestMirror {
    /// Erase request id.
    pub request_id: String,
    /// Target principal.
    pub target: String,
    /// Hex-encoded plan hash bytes.
    pub plan_hash_hex: String,
    /// Created timestamp in epoch milliseconds.
    pub created_at: i64,
    /// Expiry timestamp in epoch milliseconds.
    pub expires_at: i64,
}

impl MemoryEraseRequestMirror {
    /// Verify a `memory_erase_requests` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        lk: &LookupKey,
        request_id: &str,
        target_lookup: &[u8],
        plan_hash: &[u8],
        created_at: i64,
        expires_at: i64,
    ) -> Result<(), StoreError> {
        verify_eq(
            "memory_erase_requests.request_id",
            &self.request_id.as_str(),
            &request_id,
        )?;
        verify_bytes(
            "memory_erase_requests.target_lookup",
            &lookup_value(lk, LookupDomain::Owner, self.target.as_bytes()),
            target_lookup,
        )?;
        let observed_hex = crate::seal::encode_hex(plan_hash);
        verify_eq(
            "memory_erase_requests.plan_hash",
            &self.plan_hash_hex,
            &observed_hex,
        )?;
        verify_eq(
            "memory_erase_requests.created_at",
            &self.created_at,
            &created_at,
        )?;
        verify_eq(
            "memory_erase_requests.expires_at",
            &self.expires_at,
            &expires_at,
        )?;
        Ok(())
    }
}

/// Canonical row mirror for `<schema>.memory_erasure_outbox`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryErasureOutboxMirror {
    /// Outbox sequence number.
    pub seq: i64,
    /// Target instance id.
    pub instance_id: String,
    /// Created timestamp in epoch milliseconds.
    pub created_at: i64,
    /// Swept timestamp, if completed.
    pub swept_at: Option<i64>,
}

impl MemoryErasureOutboxMirror {
    /// Verify a `memory_erasure_outbox` row.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on any discrepancy.
    pub fn verify(
        &self,
        seq: i64,
        instance_id: &str,
        created_at: i64,
        swept_at: Option<i64>,
    ) -> Result<(), StoreError> {
        verify_eq("memory_erasure_outbox.seq", &self.seq, &seq)?;
        verify_eq(
            "memory_erasure_outbox.instance_id",
            &self.instance_id.as_str(),
            &instance_id,
        )?;
        verify_eq(
            "memory_erasure_outbox.created_at",
            &self.created_at,
            &created_at,
        )?;
        verify_eq("memory_erasure_outbox.swept_at", &self.swept_at, &swept_at)?;
        Ok(())
    }
}
