//! Strict v1 validation for [`ArchiveManifest`] and [`ArchiveItem`] matching
//! `schemas/space-archive.v1.json` and `schemas/archive-item.v1.json`.

use std::collections::BTreeSet;

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::access::validate_token;
use crate::backend::BackendKind;
use crate::canonical::ContentHash;
use crate::document::is_slug;
use crate::error::{Result, StoreError};

use super::{
    ARCHIVE_FILES, ARCHIVE_VERSION, ArchiveItem, ArchiveManifest, ArchiveMemoryKey,
    ArchiveMemoryKeys, base64url_decode,
};

const SENSITIVITIES: &[&str] = &["public", "internal", "confidential", "restricted"];

const DOCUMENT_FLAGS: &[&str] = &[
    "broken-links",
    "fields-limited",
    "hidden-text",
    "instruction-like",
    "schema-invalid",
    "type-defaulted",
];

const CHANGE_KINDS: &[&str] = &["put", "delete", "record", "standing"];

const MEMORY_CHANGE_KINDS: &[&str] = &[
    "created",
    "observed",
    "invalidated",
    "confirmed",
    "erased",
    "purged",
];

/// Deserializer for required nullable fields: accepts `null` or a value, but refuses an omitted
/// JSON key (unlike serde's default `Option<T>`).
pub(super) fn deserialize_required_nullable<'de, D, T>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

fn check_visible_ascii(what: &str, value: &str, max_len: usize) -> Result<()> {
    let ok = !value.is_empty()
        && value.len() <= max_len
        && value.bytes().all(|b| (b'!'..=b'~').contains(&b));
    if ok {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "{what} must be 1 to {max_len} visible ASCII characters"
        )))
    }
}

fn check_hex64(what: &str, value: &str) -> Result<()> {
    let ok = value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if ok {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "{what} must be 64 lowercase hexadecimal characters"
        )))
    }
}

/// Exact UTC millisecond timestamp: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
fn check_utc_ms(what: &str, value: &str) -> Result<()> {
    let b = value.as_bytes();
    let shape = b.len() == 24
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && b[10] == b'T'
        && b[11..13].iter().all(u8::is_ascii_digit)
        && b[13] == b':'
        && b[14..16].iter().all(u8::is_ascii_digit)
        && b[16] == b':'
        && b[17..19].iter().all(u8::is_ascii_digit)
        && b[19] == b'.'
        && b[20..23].iter().all(u8::is_ascii_digit)
        && b[23] == b'Z';
    if shape {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "{what} must be a UTC millisecond timestamp (YYYY-MM-DDTHH:MM:SS.mmmZ)"
        )))
    }
}

fn check_document_id(id: &str) -> Result<()> {
    let ok = id.len() <= 512
        && id
            .split_once('/')
            .is_some_and(|(collection, path)| is_slug(collection) && !path.is_empty());
    if ok {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "document id `{id}` must be <collection>/<path> with a valid collection slug"
        )))
    }
}

fn check_object(what: &str, value: &Value) -> Result<()> {
    if value.is_object() {
        Ok(())
    } else {
        Err(StoreError::invalid(format!("{what} must be a JSON object")))
    }
}

impl ArchiveManifest {
    /// Validate every v1 schema constraint (`schemas/space-archive.v1.json`).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the violated rule.
    pub fn validate(&self) -> Result<()> {
        if self.version != ARCHIVE_VERSION {
            return Err(StoreError::invalid(format!(
                "archive manifest version must be {ARCHIVE_VERSION}, got {}",
                self.version
            )));
        }
        if !is_slug(&self.space) {
            return Err(StoreError::invalid(
                "archive manifest space must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        check_utc_ms("archive manifest createdAt", &self.created_at)?;
        if self.source.store_traits < 3 {
            return Err(StoreError::invalid(
                "archive manifest source.storeTraits must be at least 3",
            ));
        }
        check_visible_ascii(
            "archive manifest source.storeId",
            &self.source.store_id,
            128,
        )?;
        if self.files.is_empty() || self.files.len() > ARCHIVE_FILES.len() {
            return Err(StoreError::invalid(
                "archive manifest files must contain 1 to 7 entries",
            ));
        }
        let mut seen = BTreeSet::new();
        for entry in &self.files {
            if !ARCHIVE_FILES.contains(&entry.name.as_str()) {
                return Err(StoreError::invalid(format!(
                    "archive manifest names unknown file `{}`",
                    entry.name
                )));
            }
            if !seen.insert(entry.name.as_str()) {
                return Err(StoreError::invalid(format!(
                    "archive manifest lists `{}` more than once",
                    entry.name
                )));
            }
            check_hex64("archive file sha256", &entry.sha256)?;
        }
        match (&self.source.kind, &self.memory_keys) {
            (BackendKind::Postgres, ArchiveMemoryKeys::Epochs { epochs }) => {
                let unique: BTreeSet<u64> = epochs.iter().copied().collect();
                if unique.len() != epochs.len() {
                    return Err(StoreError::invalid(
                        "archive manifest memoryKeys.epochs must not repeat epochs",
                    ));
                }
            }
            (BackendKind::Embedded, ArchiveMemoryKeys::Keyfile { store_id }) => {
                check_visible_ascii("archive manifest memoryKeys.storeId", store_id, 128)?;
            }
            _ => {
                return Err(StoreError::invalid(
                    "archive manifest memoryKeys kind must match source.kind",
                ));
            }
        }
        ContentHash::parse(self.digest.as_str())?;
        if self.keys != "excluded" {
            return Err(StoreError::invalid(
                "archive manifest keys must be \"excluded\"",
            ));
        }
        Ok(())
    }

    /// Decode and validate a v1 manifest from raw JSON [`Value`].
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if deserialization or v1 schema validation fails.
    pub fn from_value(value: Value) -> Result<Self> {
        let manifest: Self = serde_json::from_value(value)
            .map_err(|e| StoreError::invalid(format!("archive manifest: {e}")))?;
        manifest.validate()?;
        Ok(manifest)
    }

    /// Decode and validate a v1 manifest from a JSON string.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if JSON parsing or v1 schema validation fails.
    pub fn from_json(text: &str) -> Result<Self> {
        let value: Value = serde_json::from_str(text)
            .map_err(|e| StoreError::invalid(format!("archive manifest json: {e}")))?;
        Self::from_value(value)
    }
}

fn check_access_list(label: &str, access: &[String]) -> Result<()> {
    if access.is_empty() {
        return Err(StoreError::invalid(format!("{label} must not be empty")));
    }
    let mut seen = BTreeSet::new();
    for token in access {
        validate_token(token)?;
        if !seen.insert(token.as_str()) {
            return Err(StoreError::invalid(format!(
                "{label} repeats token `{token}`"
            )));
        }
    }
    Ok(())
}

impl ArchiveItem {
    /// Validate every v1 schema constraint (`schemas/archive-item.v1.json`).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the violated rule.
    pub fn validate(&self) -> Result<()> {
        match self {
            Self::Document {
                id,
                rev,
                bytes,
                metadata,
                envelope,
                access,
                sensitivity,
                flags,
                own,
                held,
            } => {
                check_document_id(id)?;
                if let Some(own) = own {
                    check_object("document own mark", own)?;
                }
                if let Some(held) = held {
                    ContentHash::parse(held)?;
                }
                if *rev < 1 {
                    return Err(StoreError::invalid(
                        "document archive item rev must be >= 1",
                    ));
                }
                base64url_decode(bytes)?;
                check_object("document metadata", metadata)?;
                check_object("document envelope", envelope)?;
                if access.is_empty() {
                    return Err(StoreError::invalid("document access must not be empty"));
                }
                let mut seen_access = BTreeSet::new();
                for token in access {
                    validate_token(token)?;
                    if !seen_access.insert(token.as_str()) {
                        return Err(StoreError::invalid(format!(
                            "document access repeats token `{token}`"
                        )));
                    }
                }
                if !SENSITIVITIES.contains(&sensitivity.as_str()) {
                    return Err(StoreError::invalid(format!(
                        "document sensitivity `{sensitivity}` is invalid"
                    )));
                }
                let mut seen_flags = BTreeSet::new();
                for flag in flags {
                    if !DOCUMENT_FLAGS.contains(&flag.as_str()) {
                        return Err(StoreError::invalid(format!(
                            "document flag `{flag}` is invalid"
                        )));
                    }
                    if !seen_flags.insert(flag.as_str()) {
                        return Err(StoreError::invalid(format!(
                            "document flags repeat `{flag}`"
                        )));
                    }
                }
            }
            Self::Record {
                ns,
                record_kind,
                id,
                rev,
                body,
                envelope,
                standing,
            } => {
                if ns.is_empty() || record_kind.is_empty() || id.is_empty() {
                    return Err(StoreError::invalid(
                        "record archive item ns, recordKind and id must be non-empty",
                    ));
                }
                if *rev < 1 {
                    return Err(StoreError::invalid("record archive item rev must be >= 1"));
                }
                // A record's body is any JSON value its write accepted (`check_record`).
                let _ = body;
                check_object("record envelope", envelope)?;
                if let Some(standing) = standing {
                    check_object("record standing", standing)?;
                }
            }
            Self::Change {
                rev,
                change,
                target,
                content_hash,
                at,
                access,
                principal,
                ..
            } => {
                if *rev < 1 {
                    return Err(StoreError::invalid("change archive item rev must be >= 1"));
                }
                if !CHANGE_KINDS.contains(&change.as_str()) {
                    return Err(StoreError::invalid(format!(
                        "change archive item kind `{change}` is invalid"
                    )));
                }
                if target.is_empty() {
                    return Err(StoreError::invalid(
                        "change archive item target must be non-empty",
                    ));
                }
                if let Some(hash) = content_hash {
                    ContentHash::parse(hash)?;
                }
                check_utc_ms("change archive item at", at)?;
                if let Some(access) = access {
                    check_access_list("change access", access)?;
                }
                if let Some(principal) = principal
                    && principal.is_empty()
                {
                    return Err(StoreError::invalid(
                        "change archive item principal must be non-empty",
                    ));
                }
            }
            Self::Graph {
                origin,
                rev,
                contribution,
            } => {
                if origin.is_empty() {
                    return Err(StoreError::invalid(
                        "graph archive item origin must be non-empty",
                    ));
                }
                if *rev < 1 {
                    return Err(StoreError::invalid("graph archive item rev must be >= 1"));
                }
                check_object("graph contribution", contribution)?;
            }
            Self::Memory {
                id,
                version,
                metadata,
                sealed,
                aad,
                ..
            } => {
                if id.is_empty() {
                    return Err(StoreError::invalid(
                        "memory archive item id must be non-empty",
                    ));
                }
                if *version < 1 {
                    return Err(StoreError::invalid(
                        "memory archive item version must be >= 1",
                    ));
                }
                check_object("memory metadata", metadata)?;
                for blob in sealed.values() {
                    base64url_decode(blob)?;
                }
                if *aad < 1 {
                    return Err(StoreError::invalid("memory archive item aad must be >= 1"));
                }
            }
            Self::MemoryKey { id, key } => {
                if id.is_empty() {
                    return Err(StoreError::invalid(
                        "memory-key archive item id must be non-empty",
                    ));
                }
                match key {
                    ArchiveMemoryKey::Wrapped { wrapped, .. } => {
                        if wrapped.is_empty() {
                            return Err(StoreError::invalid(
                                "wrapped memory key must be non-empty",
                            ));
                        }
                        base64url_decode(wrapped)?;
                    }
                    ArchiveMemoryKey::Keyfile { store_id } => {
                        check_visible_ascii("memory-key storeId", store_id, 128)?;
                    }
                }
            }
            Self::MemoryChange {
                rev,
                change,
                id,
                record_version,
                at,
                access,
                owner,
                agent,
                principal,
                ..
            } => {
                if *rev < 1 {
                    return Err(StoreError::invalid(
                        "memory-change archive item rev must be >= 1",
                    ));
                }
                if !MEMORY_CHANGE_KINDS.contains(&change.as_str()) {
                    return Err(StoreError::invalid(format!(
                        "memory-change kind `{change}` is invalid"
                    )));
                }
                if id.is_empty() {
                    return Err(StoreError::invalid(
                        "memory-change archive item id must be non-empty",
                    ));
                }
                if *record_version < 1 {
                    return Err(StoreError::invalid(
                        "memory-change archive item recordVersion must be >= 1",
                    ));
                }
                check_utc_ms("memory-change archive item at", at)?;
                if let Some(access) = access {
                    check_access_list("memory-change access", access)?;
                }
                if let Some(owner) = owner
                    && owner.is_empty()
                {
                    return Err(StoreError::invalid(
                        "memory-change archive item owner must be non-empty",
                    ));
                }
                if let Some(agent) = agent
                    && agent.is_empty()
                {
                    return Err(StoreError::invalid(
                        "memory-change archive item agent must be non-empty",
                    ));
                }
                if let Some(principal) = principal
                    && principal.is_empty()
                {
                    return Err(StoreError::invalid(
                        "memory-change archive item principal must be non-empty",
                    ));
                }
            }
            Self::MemoryErasure {
                owner,
                key_prefix,
                erased_at,
                ..
            } => {
                if owner.is_empty() || key_prefix.is_empty() {
                    return Err(StoreError::invalid(
                        "memory-erasure archive item owner and keyPrefix must be non-empty",
                    ));
                }
                check_utc_ms("memory-erasure archive item erasedAt", erased_at)?;
            }
            Self::MemoryReceipt {
                owner,
                authority,
                key,
                rev,
                at,
                receipt,
            } => {
                if owner.is_empty() || authority.is_empty() || key.is_empty() {
                    return Err(StoreError::invalid(
                        "memory-receipt archive item owner, authority and key must be non-empty",
                    ));
                }
                if *rev < 1 {
                    return Err(StoreError::invalid(
                        "memory-receipt archive item rev must be >= 1",
                    ));
                }
                check_utc_ms("memory-receipt archive item at", at)?;
                serde_json::from_str::<Value>(receipt).map_err(|_| {
                    StoreError::invalid("memory-receipt archive item receipt must be JSON text")
                })?;
            }
        }
        Ok(())
    }

    /// Decode and validate a v1 archive item from raw JSON [`Value`].
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if deserialization or v1 schema validation fails.
    pub fn from_value(value: Value) -> Result<Self> {
        let item: Self = serde_json::from_value(value)
            .map_err(|e| StoreError::invalid(format!("archive item: {e}")))?;
        item.validate()?;
        Ok(item)
    }

    /// Decode and validate a v1 archive item from a JSON line.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if JSON parsing or v1 schema validation fails.
    pub fn from_json(text: &str) -> Result<Self> {
        let value: Value = serde_json::from_str(text)
            .map_err(|e| StoreError::invalid(format!("archive item json: {e}")))?;
        Self::from_value(value)
    }
}
