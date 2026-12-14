//! Shared stale- and legacy-archive binding resolution for record-lane export/import and v1->v2
//! migration across every [`DocumentStore`](crate::DocumentStore) backend.

use serde_json::Value;

use super::{Extracted, RecordDecl, extract};
use crate::archive::base64url_decode;
use crate::canonical::ContentHash;
use crate::error::{Result, StoreError};

/// Extract text wording and match digest under `decl` without validating key pointers, so a
/// temporary invalid key value (e.g. a number at a declared key pointer) never breaks wording or
/// match comparisons.
///
/// # Errors
/// Same as [`extract`] for text pointers and declaration checks.
pub fn text_only_extract(decl: &RecordDecl, body: &Value) -> Result<Extracted> {
    let text_only = RecordDecl {
        keys: Vec::new(),
        ..decl.clone()
    };
    extract(&text_only, body)
}

/// Look up the `wordingHash` recorded on the decision matching `affirmedSeq`, if any.
#[must_use]
pub fn lookup_affirmed_wording(standing: &Value) -> Option<&str> {
    let target_seq = standing.get("affirmedSeq").and_then(Value::as_i64)?;
    standing
        .get("decisions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|d| d.get("seq").and_then(Value::as_i64) == Some(target_seq))
        .and_then(|d| d.get("wordingHash").and_then(Value::as_str))
}

/// Resolved wording and match bindings for a stale or legacy archived standing payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedStaleBindings {
    /// Whether the wording binding could be established (explicit `laneWordingHash` or an
    /// `affirmedSeq` decision's `wordingHash`).
    pub wording_bound: bool,
    /// Established wording hash (`None` if explicitly `null` or unbound).
    pub wording_hash: Option<String>,
    /// Whether the match digest binding could be established (explicit `laneMatchDigest` or
    /// cryptographic proof via matching `affirmedSeq` wording hash over all `decl.text`).
    pub match_bound: bool,
    /// Established 32-byte match digest (`None` if explicitly `null` or unbound).
    pub match_digest: Option<[u8; 32]>,
}

/// Resolve wording and match bindings for an archived or legacy standing payload.
///
/// Honors explicit `laneWordingHash` / `laneMatchDigest` when present. When absent, establishes
/// wording only from an `affirmedSeq` decision's `wordingHash`, and establishes match digest only
/// when that `wordingHash` cryptographically matches `text_only_extract(decl, body)` (proving
/// every declared text pointer, including `decl.matched`, is unchanged). When a binding cannot be
/// established, marks it unbound so callers fail closed by clearing dependent evidence or vectors.
///
/// # Errors
/// [`StoreError::Invalid`] if `laneWordingHash` or `laneMatchDigest` is malformed.
pub fn resolve_stale_bindings(
    decl: &RecordDecl,
    body: &Value,
    standing: &Value,
) -> Result<ResolvedStaleBindings> {
    let explicit_wording = match standing.get("laneWordingHash") {
        Some(Value::String(raw)) => {
            ContentHash::parse(raw).map_err(|e| {
                StoreError::invalid(format!("archived standing `laneWordingHash`: {e}"))
            })?;
            Some(Some(raw.clone()))
        }
        Some(Value::Null) => Some(None),
        Some(_) => {
            return Err(StoreError::invalid(
                "archived standing `laneWordingHash` must be a string or null",
            ));
        }
        None => None,
    };
    let explicit_match = match standing.get("laneMatchDigest") {
        Some(Value::String(raw)) => {
            let bytes = base64url_decode(raw)?;
            let arr: [u8; 32] = bytes.try_into().map_err(|_| {
                StoreError::invalid("archived standing `laneMatchDigest` must be 32 bytes")
            })?;
            Some(Some(arr))
        }
        Some(Value::Null) => Some(None),
        Some(_) => {
            return Err(StoreError::invalid(
                "archived standing `laneMatchDigest` must be a base64url string or null",
            ));
        }
        None => None,
    };

    let affirmed_wording = lookup_affirmed_wording(standing);
    Ok(resolve_bindings_from_parts(
        decl,
        body,
        explicit_wording,
        explicit_match,
        affirmed_wording,
    ))
}

/// Core binding resolution shared by [`resolve_stale_bindings`] and
/// [`crate::archive::ArchivedStanding::resolve_bindings`].
#[must_use]
pub(crate) fn resolve_bindings_from_parts(
    decl: &RecordDecl,
    body: &Value,
    explicit_wording: Option<Option<String>>,
    explicit_match: Option<Option<[u8; 32]>>,
    affirmed_wording: Option<&str>,
) -> ResolvedStaleBindings {
    let (wording_bound, wording_hash) = match explicit_wording {
        Some(opt) => (true, opt),
        None => match affirmed_wording {
            Some(w) => (true, Some(w.to_owned())),
            None => (false, None),
        },
    };
    let (match_bound, match_digest) = match explicit_match {
        Some(opt) => (true, opt),
        None => {
            if let Some(ref bound_w) = wording_hash
                && let Ok(text_ex) = text_only_extract(decl, body)
                && text_ex.wording_hash.as_ref().map(|h| h.as_str()) == Some(bound_w.as_str())
            {
                (true, text_ex.match_digest)
            } else {
                (false, None)
            }
        }
    };

    ResolvedStaleBindings {
        wording_bound,
        wording_hash,
        match_bound,
        match_digest,
    }
}
