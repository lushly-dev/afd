//! Documents, records, changes and paging (specification sections 3.1 and 5.4).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::access::AccessSet;
use crate::canonical::{ContentHash, base64_bytes, canonical_json};
use crate::envelope::{ByAt, Envelope, Sensitivity};
use crate::error::{Result, StoreError};

/// A space store's revision: from 1, shared by documents, records and tombstones.
pub type Rev = u64;

/// `<collection>/<path>`, at most [`MAX_DOC_ID_BYTES`] bytes.
pub type DocId = String;

/// The longest document id, in bytes.
pub const MAX_DOC_ID_BYTES: usize = 512;
/// The largest document, in bytes (`max_file_bytes` is at most 16 MiB).
pub const MAX_DOCUMENT_BYTES: usize = 16 * 1024 * 1024;
/// The largest everything-but-the-bytes part of a document record, in bytes of JSON.
pub const MAX_DOCUMENT_METADATA_BYTES: usize = 256 * 1024;
/// The largest record body, in bytes of canonical JSON (2 MiB).
pub const MAX_RECORD_BYTES: usize = 2 * 1024 * 1024;
/// The most documents `list_documents` and `list_records` return in one page.
pub const MAX_LIST_LIMIT: u32 = 500;
/// The most document ids `DocumentStore::documents_exist` takes in one call.
pub const MAX_DOC_EXISTS_LOOKUP: usize = 1000;
/// The most document ids `DocumentStore::documents_meta` takes in one call.
pub const MAX_DOC_META_LOOKUP: usize = 1000;
/// The most changes `changes` returns in one call.
pub const MAX_CHANGES_LIMIT: u32 = 1000;

/// A write's compare-and-set condition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expect {
    /// No condition.
    Any,
    /// Nothing is stored there.
    Absent,
    /// What is stored has this content hash.
    Hash(ContentHash),
    /// What is stored is at this revision (protects against metadata- and access-only changes
    /// whose content hash is unchanged).
    Rev(Rev),
}

/// A document's lifecycle status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Not yet trusted.
    Draft,
    /// The default.
    Stable,
    /// Replaced or withdrawn.
    Deprecated,
}

/// The verification tier, derived from the frontmatter (section 9.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    /// Never verified.
    Unverified,
    /// A machine confirmed it.
    Machine,
    /// A person reviewed it.
    Human,
    /// An owner verified it.
    Owner,
}

/// A document's verification state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Verification {
    /// The tier.
    pub tier: Tier,
    /// The latest verification.
    pub last: Option<ByAt>,
    /// How many there are.
    pub count: u32,
}

/// What ingestion noticed about a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Flag {
    /// A link resolves to nothing.
    BrokenLinks,
    /// Frontmatter fields were dropped by the caps.
    FieldsLimited,
    /// Zero-width, bidirectional or tag characters, or a long HTML comment.
    HiddenText,
    /// The injection scan matched.
    InstructionLike,
    /// The frontmatter failed the schema pack.
    SchemaInvalid,
    /// `type` was absent and defaulted.
    TypeDefaulted,
}

/// The document record, version 1, without its revision (`schemas/document.v1.json`): what
/// `put_document` takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentWrite {
    /// Always 1.
    pub version: u32,
    /// `<collection>/<path without .md>`.
    pub id: DocId,
    /// The space; the store refuses another.
    pub space: String,
    /// The collection.
    pub collection: String,
    /// Relative to the collection root, with extension.
    pub path: String,
    /// `sha256:<hex>` of `bytes`.
    pub content_hash: ContentHash,
    /// The file's bytes.
    #[serde(default, with = "base64_bytes")]
    pub bytes: Vec<u8>,
    /// The parsed frontmatter, unknown keys kept.
    pub frontmatter: Map<String, Value>,
    /// The document type.
    #[serde(rename = "type")]
    pub doc_type: String,
    /// The title.
    pub title: String,
    /// The description.
    pub description: Option<String>,
    /// Tags.
    pub tags: Vec<String>,
    /// Aliases.
    pub aliases: Vec<String>,
    /// Owners, OKF actors.
    pub owners: Vec<String>,
    /// The status.
    pub status: Status,
    /// An absolute datetime with a UTC offset.
    pub stale_after: Option<String>,
    /// The replacement's id.
    pub superseded_by: Option<String>,
    /// The verification state.
    pub verification: Verification,
    /// Who may read it.
    pub access: AccessSet,
    /// How sensitive it is.
    pub sensitivity: Sensitivity,
    /// Sorted flags.
    pub flags: Vec<Flag>,
    /// Bytes.
    pub size: u64,
    /// Lines.
    pub lines: u64,
    /// The provenance envelope; its access set must equal `access`.
    pub envelope: Envelope,
}

/// A stored document: the write and the revision it took.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Document {
    /// The revision of this version.
    pub rev: Rev,
    /// The record.
    #[serde(flatten)]
    pub write: DocumentWrite,
}

impl std::ops::Deref for Document {
    type Target = DocumentWrite;

    fn deref(&self) -> &DocumentWrite {
        &self.write
    }
}

fn default_verification_tier() -> Tier {
    Tier::Unverified
}

/// A document without its bytes, frontmatter and envelope: what lists return.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocMeta {
    /// The id.
    pub id: DocId,
    /// The revision of this version.
    pub rev: Rev,
    /// The collection.
    pub collection: String,
    /// The path.
    pub path: String,
    /// The type.
    #[serde(rename = "type")]
    pub doc_type: String,
    /// The title.
    pub title: String,
    /// The status.
    pub status: Status,
    /// An absolute datetime with a UTC offset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale_after: Option<String>,
    /// The replacement's id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    /// The verification tier.
    #[serde(default = "default_verification_tier")]
    pub verification_tier: Tier,
    /// The content hash.
    pub content_hash: ContentHash,
    /// Bytes.
    pub size: u64,
    /// The sensitivity.
    pub sensitivity: Sensitivity,
    /// The access set.
    pub access: AccessSet,
    /// The flags.
    pub flags: Vec<Flag>,
}

/// A page of results; `next` is the `after` cursor of the following page, when there is one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Page<T> {
    /// The items, in order.
    pub items: Vec<T>,
    /// Pass as `after` for the next page; `None` on the last page.
    pub next: Option<String>,
}

/// `list_documents`' filters and paging. `limit` is 1 to [`MAX_LIST_LIMIT`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListQuery {
    /// Only this collection.
    pub collection: Option<String>,
    /// Only ids starting with this.
    pub prefix: Option<String>,
    /// Only this type.
    pub doc_type: Option<String>,
    /// Only ids after this one.
    pub after: Option<DocId>,
    /// Page size.
    pub limit: u32,
}

impl ListQuery {
    /// Everything, `limit` at a time.
    #[must_use]
    pub fn all(limit: u32) -> Self {
        Self {
            collection: None,
            prefix: None,
            doc_type: None,
            after: None,
            limit,
        }
    }
}

/// What a change did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    /// A document was written.
    Put,
    /// A document was deleted.
    Delete,
    /// A record was written.
    Record,
    /// A standing fact was written (records host specification, section 5.1): a person's
    /// decision on a record, with the record's target, or a person's mark on a document or its
    /// withdrawal, with the document's id. It carries no content hash, and it is not a change
    /// to a document: a sealed position does not move for it.
    Standing,
}

/// One revision's change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// The revision.
    pub rev: Rev,
    /// What it did.
    pub kind: ChangeKind,
    /// The document id, or `<ns>/<kind>/<id>` for a record.
    pub target: String,
    /// The written content's hash; for a delete, the deleted version's.
    pub content_hash: Option<String>,
    /// The writing call's trace id.
    pub trace_id: Option<String>,
    /// The writing call's effective principal, when recorded (#3406); used to decide whether a
    /// sealed caller may see `trace_id` or match `trace`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal: Option<String>,
    /// The commit time, from the call's clock (the envelope's `observedAt`).
    pub at: String,
}

/// A plugin record: JSON of at most [`MAX_RECORD_BYTES`], namespaced by plugin instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    /// The namespace, a plugin instance id.
    pub ns: String,
    /// The kind, such as `proposal` or `sync`.
    pub kind: String,
    /// The id.
    pub id: String,
    /// The revision of this version.
    pub rev: Rev,
    /// The hash of the body's canonical JSON.
    pub content_hash: ContentHash,
    /// The body.
    pub body: Value,
    /// The provenance envelope; its access set is the record's.
    pub envelope: Envelope,
}

/// What `put_record` returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordMeta {
    /// The namespace.
    pub ns: String,
    /// The kind.
    pub kind: String,
    /// The id.
    pub id: String,
    /// The revision taken.
    pub rev: Rev,
    /// The body's hash.
    pub content_hash: ContentHash,
}

/// `^[a-z][a-z0-9-]{0,62}$`, the shape of namespaces, kinds, collections and space ids.
#[must_use]
pub fn is_slug(text: &str) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && text.len() <= 63
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Check an identifier (a document id or a record id): 1 to 512 bytes, no control character.
///
/// # Errors
/// [`StoreError::Invalid`] naming the rule.
pub fn check_identifier(what: &str, text: &str) -> Result<()> {
    if text.is_empty() || text.len() > MAX_DOC_ID_BYTES || text.chars().any(char::is_control) {
        return Err(StoreError::invalid(format!(
            "{what} must be 1 to {MAX_DOC_ID_BYTES} bytes without a control character"
        )));
    }
    Ok(())
}

/// Why a relative collection path cannot safely name a file inside a collection root.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum RelativePathProblem {
    /// The path is empty.
    Empty,
    /// The path starts with `/` (absolute).
    LeadingSlash,
    /// The path contains a `\` separator.
    Backslash,
    /// The path contains a control character.
    Control,
    /// The path contains `:` (a Windows drive prefix or NTFS alternate data stream).
    Colon,
    /// The path contains an empty segment (such as `a//b` or a trailing `/`).
    EmptySegment,
    /// The path contains a `.` or `..` traversal segment.
    DotSegment,
    /// The path contains a hidden segment starting with `.` (rejected by [`check_visible_relative_path`]).
    HiddenSegment,
    /// The path contains a non-normal [`std::path::Component`].
    NonNormal,
}

fn check_relative_path_inner(
    path: &str,
    reject_hidden: bool,
) -> std::result::Result<(), RelativePathProblem> {
    if path.is_empty() {
        return Err(RelativePathProblem::Empty);
    }
    if path.starts_with('/') {
        return Err(RelativePathProblem::LeadingSlash);
    }
    if path.contains('\\') {
        return Err(RelativePathProblem::Backslash);
    }
    if path.chars().any(char::is_control) {
        return Err(RelativePathProblem::Control);
    }
    for segment in path.split('/') {
        if segment.is_empty() {
            return Err(RelativePathProblem::EmptySegment);
        }
        if segment == "." || segment == ".." {
            return Err(RelativePathProblem::DotSegment);
        }
        if reject_hidden && segment.starts_with('.') {
            return Err(RelativePathProblem::HiddenSegment);
        }
    }
    if path.contains(':') {
        return Err(RelativePathProblem::Colon);
    }
    for segment in path.split('/') {
        let mut components = std::path::Path::new(segment).components();
        match (components.next(), components.next()) {
            (Some(std::path::Component::Normal(_)), None) => {}
            _ => return Err(RelativePathProblem::NonNormal),
        }
    }
    if !std::path::Path::new(path)
        .components()
        .all(|component| matches!(component, std::path::Component::Normal(_)))
    {
        return Err(RelativePathProblem::NonNormal);
    }
    Ok(())
}

/// Check that `path` is a clean relative path with `/` separators that stays inside its root:
/// non-empty, not starting or ending with `/`, no empty, `.` or `..` segments, no control
/// characters, no `\`, no `:` (blocking Windows drive prefixes and NTFS alternate data streams
/// across all platforms), and every path and segment component is [`std::path::Component::Normal`].
///
/// Hidden segments such as `.hidden` or `.umbel-access.toml` are allowed here; use
/// [`check_visible_relative_path`] when hidden segments must also be rejected.
///
/// # Errors
/// The [`RelativePathProblem`] naming why `path` cannot be used.
pub fn check_relative_path(path: &str) -> std::result::Result<(), RelativePathProblem> {
    check_relative_path_inner(path, false)
}

/// Like [`check_relative_path`], and also rejects any segment starting with `.` as
/// [`RelativePathProblem::HiddenSegment`].
///
/// # Errors
/// The [`RelativePathProblem`] naming why `path` cannot be used.
pub fn check_visible_relative_path(path: &str) -> std::result::Result<(), RelativePathProblem> {
    check_relative_path_inner(path, true)
}

impl DocumentWrite {
    /// The checks every store makes before writing, so every backend refuses alike: version 1,
    /// identity, the bytes and their hash and size, the envelope, and that the envelope agrees
    /// with the record about space, access and sensitivity.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] or [`StoreError::TooLarge`].
    pub fn check(&self, space: &str) -> Result<()> {
        self.check_as(space, false)
    }

    /// [`check`](Self::check) for a document carried from another store as it was written (an
    /// archive restore or a space move): its envelope passes [`Envelope::check_carried`].
    ///
    /// # Errors
    /// [`StoreError::Invalid`] or [`StoreError::TooLarge`].
    pub fn check_carried(&self, space: &str) -> Result<()> {
        self.check_as(space, true)
    }

    fn check_as(&self, space: &str, carried: bool) -> Result<()> {
        if self.version != 1 {
            return Err(StoreError::invalid("document record version must be 1"));
        }
        check_identifier("a document id", &self.id)?;
        if !is_slug(&self.collection) || !self.id.starts_with(&format!("{}/", self.collection)) {
            return Err(StoreError::invalid(
                "a document id must be <collection>/<path> with a collection matching ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        if self.id.len() == self.collection.len() + 1 {
            return Err(StoreError::invalid(
                "a document id needs a path after the collection",
            ));
        }
        if self.space != space {
            return Err(StoreError::invalid(format!(
                "the document is for space `{}`; this store is space `{space}`",
                self.space
            )));
        }
        if self.bytes.len() > MAX_DOCUMENT_BYTES {
            return Err(StoreError::TooLarge(format!(
                "a document is at most {MAX_DOCUMENT_BYTES} bytes"
            )));
        }
        if ContentHash::of(&self.bytes) != self.content_hash {
            return Err(StoreError::invalid(
                "contentHash is not the hash of the bytes",
            ));
        }
        if self.size != self.bytes.len() as u64 {
            return Err(StoreError::invalid("size is not the length of the bytes"));
        }
        let access = if carried {
            self.envelope.check_carried(space)?
        } else {
            self.envelope.check(space)?
        };
        if access != self.access {
            return Err(StoreError::invalid(
                "the envelope's access set must equal the document's",
            ));
        }
        if self.envelope.sensitivity != Some(self.sensitivity) {
            return Err(StoreError::invalid(
                "the envelope's sensitivity must equal the document's",
            ));
        }
        if self.metadata_json()?.len() > MAX_DOCUMENT_METADATA_BYTES {
            return Err(StoreError::TooLarge(format!(
                "a document record without its bytes is at most {MAX_DOCUMENT_METADATA_BYTES} bytes"
            )));
        }
        Ok(())
    }

    /// The record as JSON without `bytes`: what a backend stores beside the bytes.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] if the record cannot be serialised.
    pub fn metadata_json(&self) -> Result<String> {
        let mut value = serde_json::to_value(self).map_err(|e| {
            StoreError::Corrupt(format!("a document record would not serialise: {e}"))
        })?;
        if let Value::Object(map) = &mut value {
            map.remove("bytes");
        }
        Ok(value.to_string())
    }

    /// Rebuild a record from [`DocumentWrite::metadata_json`] and its bytes.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] when the stored JSON is not a document record.
    pub fn from_metadata_json(json: &str, bytes: Vec<u8>) -> Result<Self> {
        let mut write: Self = serde_json::from_str(json).map_err(|e| {
            StoreError::Corrupt(format!("a stored document record is unreadable: {e}"))
        })?;
        write.bytes = bytes;
        Ok(write)
    }

    /// The listing form of this record at `rev`.
    #[must_use]
    pub fn meta(&self, rev: Rev) -> DocMeta {
        DocMeta {
            id: self.id.clone(),
            rev,
            collection: self.collection.clone(),
            path: self.path.clone(),
            doc_type: self.doc_type.clone(),
            title: self.title.clone(),
            status: self.status,
            stale_after: self.stale_after.clone(),
            superseded_by: self.superseded_by.clone(),
            verification_tier: self.verification.tier,
            content_hash: self.content_hash.clone(),
            size: self.size,
            sensitivity: self.sensitivity,
            access: self.access.clone(),
            flags: self.flags.clone(),
        }
    }
}

/// Check a record's coordinates and body, returning the body's content hash.
///
/// # Errors
/// [`StoreError::Invalid`] or [`StoreError::TooLarge`].
pub fn check_record(
    ns: &str,
    kind: &str,
    id: &str,
    body: &Value,
    envelope: &Envelope,
    space: &str,
) -> Result<(ContentHash, AccessSet)> {
    check_record_as(ns, kind, id, body, envelope, space, false)
}

/// [`check_record`] for a record carried from another store as it was written (an archive
/// restore or a space move): its envelope passes [`Envelope::check_carried`].
///
/// # Errors
/// [`StoreError::Invalid`] or [`StoreError::TooLarge`].
pub fn check_carried_record(
    ns: &str,
    kind: &str,
    id: &str,
    body: &Value,
    envelope: &Envelope,
    space: &str,
) -> Result<(ContentHash, AccessSet)> {
    check_record_as(ns, kind, id, body, envelope, space, true)
}

fn check_record_as(
    ns: &str,
    kind: &str,
    id: &str,
    body: &Value,
    envelope: &Envelope,
    space: &str,
    carried: bool,
) -> Result<(ContentHash, AccessSet)> {
    if !is_slug(ns) || !is_slug(kind) {
        return Err(StoreError::invalid(
            "a record namespace and kind must match ^[a-z][a-z0-9-]{0,62}$",
        ));
    }
    check_identifier("a record id", id)?;
    let canonical = canonical_json(body);
    if canonical.len() > MAX_RECORD_BYTES {
        return Err(StoreError::TooLarge(format!(
            "a record body is at most {MAX_RECORD_BYTES} bytes"
        )));
    }
    let access = if carried {
        envelope.check_carried(space)?
    } else {
        envelope.check(space)?
    };
    Ok((ContentHash::of(canonical.as_bytes()), access))
}

/// The `target` of a record's change.
#[must_use]
pub fn record_target(ns: &str, kind: &str, id: &str) -> String {
    format!("{ns}/{kind}/{id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_relative_path_accepts_clean_and_hidden_paths() {
        for good in [
            "a.md",
            "dir/a.md",
            ".hidden/x",
            ".umbel-access.toml",
            "dot.dot..md",
        ] {
            assert_eq!(check_relative_path(good), Ok(()), "{good:?}");
        }
        for visible in ["a.md", "dir/a.md", "dot.dot..md"] {
            assert_eq!(check_visible_relative_path(visible), Ok(()), "{visible:?}");
        }
        for hidden in [".hidden/x", ".umbel-access.toml", "a/.b.md", ".md"] {
            assert_eq!(
                check_visible_relative_path(hidden),
                Err(RelativePathProblem::HiddenSegment),
                "{hidden:?}"
            );
        }
    }

    #[test]
    fn check_relative_path_classifies_rejected_paths() {
        assert_eq!(check_relative_path(""), Err(RelativePathProblem::Empty));
        assert_eq!(
            check_relative_path("/a"),
            Err(RelativePathProblem::LeadingSlash)
        );
        assert_eq!(
            check_relative_path("a\\b"),
            Err(RelativePathProblem::Backslash)
        );
        for control in ["a\nb", "a\tb", "a\0b"] {
            assert_eq!(
                check_relative_path(control),
                Err(RelativePathProblem::Control),
                "{control:?}"
            );
        }
        for colon in [
            "C:state/keys/http.token",
            "c:secret.md",
            "sub/D:secret.md",
            "C:/Windows/win.ini",
            "doc.md:Zone.Identifier",
        ] {
            assert_eq!(
                check_relative_path(colon),
                Err(RelativePathProblem::Colon),
                "{colon:?}"
            );
        }
        for empty_seg in ["a//b", "a/", "a//b:c", "bad:/"] {
            assert_eq!(
                check_relative_path(empty_seg),
                Err(RelativePathProblem::EmptySegment),
                "{empty_seg:?}"
            );
        }
        for dot in [".", "..", "a/./b", "../a", "a/.."] {
            assert_eq!(
                check_relative_path(dot),
                Err(RelativePathProblem::DotSegment),
                "{dot:?}"
            );
        }
        assert_eq!(
            check_visible_relative_path(".hidden//a.md"),
            Err(RelativePathProblem::HiddenSegment)
        );
        assert_eq!(
            check_visible_relative_path("bad:/"),
            Err(RelativePathProblem::EmptySegment)
        );
    }

    #[test]
    fn doc_meta_carries_stale_fields_and_defaults_legacy_json() {
        let bytes = b"# Old\n".to_vec();
        let hash = ContentHash::of(&bytes);
        let access = AccessSet::new(["space"]).unwrap();
        let write = DocumentWrite {
            version: 1,
            id: "handbook/old".to_owned(),
            space: "main".to_owned(),
            collection: "handbook".to_owned(),
            path: "old.md".to_owned(),
            content_hash: hash.clone(),
            bytes,
            frontmatter: Map::new(),
            doc_type: "note".to_owned(),
            title: "Old".to_owned(),
            description: None,
            tags: Vec::new(),
            aliases: Vec::new(),
            owners: Vec::new(),
            status: Status::Deprecated,
            stale_after: Some("2025-06-01T00:00:00Z".to_owned()),
            superseded_by: Some("handbook/new".to_owned()),
            verification: Verification {
                tier: Tier::Human,
                last: None,
                count: 1,
            },
            access: access.clone(),
            sensitivity: Sensitivity::Internal,
            flags: Vec::new(),
            size: 6,
            lines: 1,
            envelope: serde_json::from_value(serde_json::json!({
                "version": crate::ENVELOPE_VERSION,
                "origin": "document-derived",
                "space": "main",
                "plugin": "sources",
                "traceId": "t1",
                "observedAt": "2026-01-01T00:00:00Z",
                "access": ["space"],
                "sensitivity": "internal",
                "delegationChain": [],
            }))
            .unwrap(),
        };
        let meta = write.meta(7);
        assert_eq!(meta.stale_after.as_deref(), Some("2025-06-01T00:00:00Z"));
        assert_eq!(meta.superseded_by.as_deref(), Some("handbook/new"));
        assert_eq!(meta.verification_tier, Tier::Human);

        let roundtrip: DocMeta =
            serde_json::from_str(&serde_json::to_string(&meta).unwrap()).unwrap();
        assert_eq!(roundtrip, meta);

        // Legacy DocMeta JSON without the three fields deserializes cleanly with defaults.
        let legacy = serde_json::json!({
            "id": "handbook/old",
            "rev": 7,
            "collection": "handbook",
            "path": "old.md",
            "type": "note",
            "title": "Old",
            "status": "stable",
            "contentHash": hash,
            "size": 6,
            "sensitivity": "internal",
            "access": access,
            "flags": [],
        });
        let decoded: DocMeta = serde_json::from_value(legacy).unwrap();
        assert_eq!(decoded.stale_after, None);
        assert_eq!(decoded.superseded_by, None);
        assert_eq!(decoded.verification_tier, Tier::Unverified);
    }
}
