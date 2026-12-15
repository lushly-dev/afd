//! Engine-independent stored formats for memory records, versions, and idempotency receipts
//! (D82, phase 3 section 5.4, phase 6 section 4.9).
//!
//! Both backends seal or persist these exact JSON representations so ciphertexts, archive items,
//! and replayed idempotency receipts stay byte-for-byte compatible across SQLite and PostgreSQL.

use serde_json::{Value, json};

use super::{EntryReceipt, EntryState, MemoryReceipt};
use crate::canonical::ContentHash;
use crate::document::Rev;
use crate::envelope::Envelope;
use crate::error::{Result, StoreError};

/// The opened D82 memory body payload (`subject`, `text`, `tags`, `contentHash`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredBody {
    /// One-line subject.
    pub subject: String,
    /// Full body text.
    pub text: String,
    /// Tags as stored.
    pub tags: Vec<String>,
    /// `sha256:` content hash of `subject`, newline, and `text`.
    pub content_hash: ContentHash,
}

/// Encode a memory record's sealed body plaintext JSON bytes.
#[must_use]
pub fn encode_body_plain(
    subject: &str,
    text: &str,
    tags: &[String],
    hash: &ContentHash,
) -> Vec<u8> {
    json!({
        "subject": subject,
        "text": text,
        "tags": tags,
        "contentHash": hash.as_str(),
    })
    .to_string()
    .into_bytes()
}

/// Decode a decrypted memory body plaintext JSON payload.
///
/// # Errors
/// [`StoreError::SealInvalid`] when `plain` is not valid JSON or lacks a valid `subject`,
/// `text`, `tags` string array, or `contentHash`.
pub fn decode_body_plain(id: &str, plain: &[u8]) -> Result<StoredBody> {
    let invalid = || StoreError::SealInvalid { id: id.to_owned() };
    let value: Value = serde_json::from_slice(plain).map_err(|_| invalid())?;
    let text_field = |key: &str| value[key].as_str().map(str::to_owned).ok_or_else(invalid);
    let tags = value["tags"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|t| t.as_str().map(str::to_owned).ok_or_else(invalid))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let content_hash = ContentHash::parse(&text_field("contentHash")?).map_err(|_| invalid())?;
    Ok(StoredBody {
        subject: text_field("subject")?,
        text: text_field("text")?,
        tags,
        content_hash,
    })
}

/// Split a version's full [`Envelope`] and optional invalidation `note` into the clear envelope
/// and the optional sealed-fields JSON bytes (D82, phase 3 section 5.4).
///
/// Returns `None` for the sealed payload when all six sealed fields (`sources`, `derivedFrom`,
/// `constraints`, `generated`, `contentHash`, `note`) are absent.
#[must_use]
pub fn split_version_envelope(
    envelope: &Envelope,
    note: Option<&str>,
) -> (Envelope, Option<Vec<u8>>) {
    let mut clear = envelope.clone();
    let sealed_fields = json!({
        "sources": clear.sources.take(),
        "derivedFrom": clear.derived_from.take(),
        "constraints": clear.constraints.take(),
        "generated": clear.generated.take(),
        "contentHash": clear.content_hash.take(),
        "note": note,
    });
    let all_null = sealed_fields
        .as_object()
        .is_some_and(|o| o.values().all(Value::is_null));
    let sealed = if all_null {
        None
    } else {
        Some(sealed_fields.to_string().into_bytes())
    };
    (clear, sealed)
}

fn sealed_field<T: serde::de::DeserializeOwned>(sealed: &Value, key: &str, id: &str) -> Result<T> {
    serde_json::from_value(sealed.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })
}

/// Recombine a version's clear [`Envelope`] with its decrypted sealed-fields JSON payload,
/// returning the full envelope and the optional invalidation note.
///
/// Accepts `None` (no sealed blob) or `Some(b"null")` (AD v2 authenticated empty version payload)
/// as well as a JSON object holding the six sealed fields.
///
/// # Errors
/// [`StoreError::SealInvalid`] when `sealed_plain` is not valid JSON, is neither `null` nor a
/// JSON object, or holds a field with an invalid type.
pub fn merge_version_envelope(
    id: &str,
    clear: &Envelope,
    sealed_plain: Option<&[u8]>,
) -> Result<(Envelope, Option<String>)> {
    let mut envelope = clear.clone();
    let mut note: Option<String> = None;
    if let Some(plain) = sealed_plain {
        let sealed: Value = serde_json::from_slice(plain)
            .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
        if !matches!(sealed, Value::Null | Value::Object(_)) {
            return Err(StoreError::SealInvalid { id: id.to_owned() });
        }
        envelope.sources = sealed_field(&sealed, "sources", id)?;
        envelope.derived_from = sealed_field(&sealed, "derivedFrom", id)?;
        envelope.constraints = sealed_field(&sealed, "constraints", id)?;
        envelope.generated = sealed_field(&sealed, "generated", id)?;
        envelope.content_hash = sealed_field(&sealed, "contentHash", id)?;
        note = sealed_field(&sealed, "note", id)?;
    }
    Ok((envelope, note))
}

/// Serialize a [`MemoryReceipt`] to the stored idempotency JSON format.
///
/// Omits runtime-only `replayed` and `refused` fields; callers mark `replayed = true` when
/// returning a replayed receipt loaded through [`receipt_from_json`].
#[must_use]
pub fn receipt_to_json(receipt: &MemoryReceipt) -> String {
    json!({
        "entries": receipt.entries.iter().map(|e| json!({
            "id": e.id,
            "recordVersion": e.record_version,
            "state": match e.state {
                EntryState::Created => "created",
                EntryState::Observed => "observed",
            },
            "expiresAt": e.expires_at,
        })).collect::<Vec<_>>(),
        "superseded": receipt.superseded,
        "fromRev": receipt.from_rev,
        "toRev": receipt.to_rev,
    })
    .to_string()
}

/// Deserialize a stored idempotency receipt JSON string into a [`MemoryReceipt`] with
/// `replayed = false` and `refused = None`.
///
/// # Errors
/// [`StoreError::Corrupt`] when `text` is not valid JSON or any required receipt field is
/// missing, out of range, or of the wrong type.
pub fn receipt_from_json(text: &str) -> Result<MemoryReceipt> {
    let corrupt = || StoreError::Corrupt("a stored receipt is unreadable".to_owned());
    let value: Value = serde_json::from_str(text).map_err(|_| corrupt())?;
    let rev = |key: &str| -> Result<Option<Rev>> {
        match &value[key] {
            Value::Null => Ok(None),
            v => v.as_u64().map(Some).ok_or_else(corrupt),
        }
    };
    let entries = value["entries"]
        .as_array()
        .ok_or_else(corrupt)?
        .iter()
        .map(|e| {
            Ok(EntryReceipt {
                id: e["id"].as_str().ok_or_else(corrupt)?.to_owned(),
                record_version: e["recordVersion"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(corrupt)?,
                state: match e["state"].as_str() {
                    Some("created") => EntryState::Created,
                    Some("observed") => EntryState::Observed,
                    _ => return Err(corrupt()),
                },
                expires_at: e["expiresAt"].as_i64().ok_or_else(corrupt)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let superseded = value["superseded"]
        .as_array()
        .ok_or_else(corrupt)?
        .iter()
        .map(|s| s.as_str().map(str::to_owned).ok_or_else(corrupt))
        .collect::<Result<Vec<_>>>()?;
    Ok(MemoryReceipt {
        entries,
        superseded,
        from_rev: rev("fromRev")?,
        to_rev: rev("toRev")?,
        replayed: false,
        refused: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope::{ByAt, DerivedFrom, ENVELOPE_VERSION, Origin, Sensitivity, Source};

    fn sample_envelope() -> Envelope {
        Envelope {
            version: ENVELOPE_VERSION,
            origin: Origin::AgentInferred,
            space: "main".to_owned(),
            plugin: None,
            agent: None,
            principal: Some("human:ada".to_owned()),
            session: None,
            trace_id: Some("tr-1".to_owned()),
            observed_at: "2026-12-14T10:00:00.000Z".to_owned(),
            valid_from: Some("2026-12-14T10:00:00.000Z".to_owned()),
            valid_until: None,
            confidence: None,
            authority: Some("agent".to_owned()),
            sources: None,
            generated: None,
            content_hash: None,
            derived_from: None,
            access: vec!["space".to_owned()],
            sensitivity: Some(Sensitivity::Internal),
            redactions: None,
            constraints: None,
            confirmation: None,
            delegation_chain: Some(Vec::new()),
        }
    }

    #[test]
    fn body_plain_bytes_and_round_trip() {
        let hash = ContentHash::of(b"subj\ntext");
        let tags = vec!["a".to_owned(), "b".to_owned()];
        let bytes = encode_body_plain("subj", "text", &tags, &hash);
        // Pin exact persisted JSON key order and formatting.
        let expected = format!(
            r#"{{"contentHash":"{}","subject":"subj","tags":["a","b"],"text":"text"}}"#,
            hash.as_str()
        );
        assert_eq!(String::from_utf8(bytes.clone()).unwrap(), expected);

        let decoded = decode_body_plain("mem-0001", &bytes).unwrap();
        assert_eq!(
            decoded,
            StoredBody {
                subject: "subj".to_owned(),
                text: "text".to_owned(),
                tags,
                content_hash: hash,
            }
        );

        // Corrupt / missing / bad hash fail closed with SealInvalid.
        for bad in [
            b"not-json".as_slice(),
            br#"{"subject":"s","text":"t","tags":["a"],"contentHash":"bad"}"#,
            br#"{"subject":"s","text":"t","tags":[1],"contentHash":"sha256:0000000000000000000000000000000000000000000000000000000000000000"}"#,
            br#"{"text":"t","tags":[],"contentHash":"sha256:0000000000000000000000000000000000000000000000000000000000000000"}"#,
        ] {
            assert_eq!(
                decode_body_plain("mem-0001", bad).unwrap_err(),
                StoreError::SealInvalid {
                    id: "mem-0001".to_owned(),
                }
            );
        }
    }

    #[test]
    fn version_envelope_split_and_merge_round_trip() {
        let base = sample_envelope();
        let (clear, sealed) = split_version_envelope(&base, None);
        assert!(sealed.is_none());
        assert_eq!(clear, base);

        // Both None and AD v2's `b"null"` merge cleanly back to the clear envelope.
        let (merged_none, note_none) = merge_version_envelope("mem-1", &clear, None).unwrap();
        assert_eq!(merged_none, base);
        assert_eq!(note_none, None);
        let (merged_null, note_null) =
            merge_version_envelope("mem-1", &clear, Some(b"null")).unwrap();
        assert_eq!(merged_null, base);
        assert_eq!(note_null, None);

        // Populated sealed fields + invalidation note round-trip identically.
        let mut full = sample_envelope();
        full.sources = Some(vec![Source {
            resource: "doc:1".to_owned(),
            id: None,
            title: None,
            author: None,
            last_modified: None,
        }]);
        full.derived_from = Some(vec![DerivedFrom {
            kind: "memory".to_owned(),
            id: "mem-0".to_owned(),
            content_hash: format!("sha256:{}", "a".repeat(64)),
        }]);
        full.constraints = Some(vec!["no-pii".to_owned()]);
        full.generated = Some(ByAt {
            by: "agent:a".to_owned(),
            at: "2026-12-14T10:00:00.000Z".to_owned(),
        });
        full.content_hash = Some(format!("sha256:{}", "b".repeat(64)));

        let (clear_full, sealed_full) = split_version_envelope(&full, Some("superseded note"));
        assert!(clear_full.sources.is_none());
        assert!(clear_full.derived_from.is_none());
        assert!(clear_full.constraints.is_none());
        assert!(clear_full.generated.is_none());
        assert!(clear_full.content_hash.is_none());
        let sealed_bytes = sealed_full.expect("populated sealed payload");
        let expected_sealed = format!(
            r#"{{"constraints":["no-pii"],"contentHash":"sha256:{}","derivedFrom":[{{"contentHash":"sha256:{}","id":"mem-0","kind":"memory"}}],"generated":{{"at":"2026-12-14T10:00:00.000Z","by":"agent:a"}},"note":"superseded note","sources":[{{"resource":"doc:1"}}]}}"#,
            "b".repeat(64),
            "a".repeat(64),
        );
        assert_eq!(
            String::from_utf8(sealed_bytes.clone()).unwrap(),
            expected_sealed
        );

        let (rebuilt, note) =
            merge_version_envelope("mem-1", &clear_full, Some(&sealed_bytes)).unwrap();
        assert_eq!(rebuilt, full);
        assert_eq!(note.as_deref(), Some("superseded note"));

        // Malformed JSON, non-object/non-null JSON, and wrong field types fail closed with SealInvalid.
        for bad in [
            b"not-json".as_slice(),
            b"123",
            b"[]",
            br#"{"constraints":"not-an-array"}"#,
            br#"{"note":42}"#,
        ] {
            assert_eq!(
                merge_version_envelope("mem-1", &clear_full, Some(bad)).unwrap_err(),
                StoreError::SealInvalid {
                    id: "mem-1".to_owned(),
                }
            );
        }
    }

    #[test]
    fn receipt_json_bytes_round_trip_and_refusals() {
        let receipt = MemoryReceipt {
            entries: vec![
                EntryReceipt {
                    id: "mem-0001".to_owned(),
                    record_version: 1,
                    state: EntryState::Created,
                    expires_at: 1_760_000_000_000,
                },
                EntryReceipt {
                    id: "mem-0002".to_owned(),
                    record_version: 2,
                    state: EntryState::Observed,
                    expires_at: 1_760_086_400_000,
                },
            ],
            superseded: vec!["mem-0000".to_owned()],
            from_rev: Some(10),
            to_rev: Some(12),
            replayed: false,
            refused: None,
        };
        let encoded = receipt_to_json(&receipt);
        // Pin exact persisted JSON shape and key ordering.
        assert_eq!(
            encoded,
            r#"{"entries":[{"expiresAt":1760000000000,"id":"mem-0001","recordVersion":1,"state":"created"},{"expiresAt":1760086400000,"id":"mem-0002","recordVersion":2,"state":"observed"}],"fromRev":10,"superseded":["mem-0000"],"toRev":12}"#
        );
        assert_eq!(receipt_from_json(&encoded).unwrap(), receipt);

        // Empty revs round-trip as JSON null.
        let empty = MemoryReceipt {
            entries: Vec::new(),
            superseded: Vec::new(),
            from_rev: None,
            to_rev: None,
            replayed: false,
            refused: None,
        };
        let encoded_empty = receipt_to_json(&empty);
        assert_eq!(
            encoded_empty,
            r#"{"entries":[],"fromRev":null,"superseded":[],"toRev":null}"#
        );
        assert_eq!(receipt_from_json(&encoded_empty).unwrap(), empty);

        // Corrupt JSON, unknown state, u32 overflow, negative rev, and non-string superseded fail closed.
        for bad in [
            "not-json",
            r#"{"entries":[{"expiresAt":1,"id":"m","recordVersion":4294967296,"state":"created"}],"fromRev":1,"superseded":[],"toRev":1}"#,
            r#"{"entries":[{"expiresAt":1,"id":"m","recordVersion":1,"state":"updated"}],"fromRev":1,"superseded":[],"toRev":1}"#,
            r#"{"entries":[],"fromRev":-1,"superseded":[],"toRev":null}"#,
            r#"{"entries":[],"fromRev":null,"superseded":[1],"toRev":null}"#,
        ] {
            assert_eq!(
                receipt_from_json(bad).unwrap_err(),
                StoreError::Corrupt("a stored receipt is unreadable".to_owned())
            );
        }
    }
}
