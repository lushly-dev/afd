//! Shared validation checks and helpers for the memory store (phase 3 section 5.2, D70).

use sha2::{Digest, Sha256};

use crate::access::ReaderFilter;
use crate::canonical::ContentHash;
use crate::envelope::Authority;
use crate::error::{Result, StoreError};

use super::{
    Forget, ForgetSelector, Invalidate, MAX_FORGET_IDS, MAX_INVALIDATION_NOTE_CHARS,
    MAX_MEMORY_BATCH, MAX_MEMORY_KEY_CHARS, MAX_MEMORY_SUBJECT_CHARS, MAX_MEMORY_TAG_CHARS,
    MAX_MEMORY_TAGS, MAX_MEMORY_TEXT_BYTES, MAX_SUPERSEDES, MemoryBatch, MemoryWrite, Millis,
    parse_instant,
};

/// Refuse a derivation reader (section 13, D81): every memory read calls this first.
///
/// # Errors
/// [`StoreError::Invalid`] for [`ReaderFilter::derivation`].
pub fn refuse_derivation(reader: &ReaderFilter) -> Result<()> {
    if reader.is_derivation() {
        Err(StoreError::invalid(
            "the memory store refuses a derivation read in phase 3",
        ))
    } else {
        Ok(())
    }
}

/// `sha256:` of `subject`, a newline and `text`.
#[must_use]
pub fn memory_content_hash(subject: &str, text: &str) -> ContentHash {
    let mut body = String::with_capacity(subject.len() + 1 + text.len());
    body.push_str(subject);
    body.push('\n');
    body.push_str(text);
    ContentHash::of(body.as_bytes())
}

/// A record id from the first 12 bytes of SHA-256 over the space, the trace id, the entry's
/// ordinal in the call, the clock and one draw from the operating system's random source
/// (section 4). Never derived from the text.
#[must_use]
pub fn derive_memory_id(
    space: &str,
    trace_id: &str,
    ordinal: u32,
    at: Millis,
    draw: u64,
) -> String {
    let mut hasher = Sha256::new();
    for part in [space, trace_id] {
        hasher.update(part.as_bytes());
        hasher.update([0]);
    }
    hasher.update(ordinal.to_be_bytes());
    hasher.update(at.to_be_bytes());
    hasher.update(draw.to_be_bytes());
    let digest = hasher.finalize();
    let mut id = String::from("mem-");
    for byte in &digest[..12] {
        id.push_str(&format!("{byte:02x}"));
    }
    id
}

/// Check a record id: `mem-` and 24 lowercase hex digits.
///
/// # Errors
/// [`StoreError::Invalid`] otherwise.
pub fn check_memory_id(id: &str) -> Result<()> {
    let valid = id.strip_prefix("mem-").is_some_and(|hex| {
        hex.len() == 24 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    });
    if valid {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "`{id}` is not a memory id: mem- and 24 lowercase hex digits"
        )))
    }
}

/// Check a `project` or `session` label: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`.
///
/// # Errors
/// [`StoreError::Invalid`] naming `what`.
pub fn check_label(what: &str, label: &str) -> Result<()> {
    let mut bytes = label.bytes();
    let valid = bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && label.len() <= 128
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if valid {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "{what} `{label}` must match ^[A-Za-z0-9][A-Za-z0-9._-]{{0,127}}$"
        )))
    }
}

/// Check a principal string: `<kind>:<id>` with kind human, agent, service or script.
///
/// # Errors
/// [`StoreError::Invalid`] naming `what`.
pub fn check_principal(what: &str, principal: &str) -> Result<()> {
    let (kind, id) = principal.split_once(':').unwrap_or(("", ""));
    let valid = matches!(kind, "human" | "agent" | "service" | "script")
        && (1..=128).contains(&id.chars().count())
        && !id.chars().any(char::is_control);
    if valid {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "{what} must be <kind>:<id> with kind human, agent, service or script"
        )))
    }
}

fn check_key(what: &str, key: &str) -> Result<()> {
    if key.is_empty()
        || key.chars().count() > MAX_MEMORY_KEY_CHARS
        || key.chars().any(char::is_control)
    {
        Err(StoreError::invalid(format!(
            "{what} must be 1 to 256 characters with no control character"
        )))
    } else {
        Ok(())
    }
}

/// Whether a capture key is under an erased prefix (section 7.2): equal to it, or the prefix
/// ends in `:` and the key starts with it, so `w1` does not cover `w10`.
#[must_use]
pub fn capture_key_under(prefix: &str, key: &str) -> bool {
    key == prefix || (prefix.ends_with(':') && key.starts_with(prefix))
}

/// The session-wide prefix of a capture key, `<harness>:<session>:`, which a forget by session
/// erases; `None` when the key has fewer than two `:`-separated parts before a window.
#[must_use]
pub fn capture_session_prefix(key: &str) -> Option<String> {
    let mut parts = key.splitn(3, ':');
    let (harness, session) = (parts.next()?, parts.next()?);
    parts.next()?;
    Some(format!("{harness}:{session}:"))
}

/// Whether `given` (`sha256:` and at least 16 hex digits, or the hex alone) is a prefix of
/// `hash`: how `confirm` ties a confirmation to the text shown (section 8.7).
#[must_use]
pub fn content_hash_prefix_matches(hash: &ContentHash, given: &str) -> bool {
    let hex = given.strip_prefix("sha256:").unwrap_or(given);
    hex.len() >= 16
        && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && hash.as_str()["sha256:".len()..].starts_with(hex)
}

impl MemoryWrite {
    /// The checks every backend makes on an entry written in `space` (sections 2.1, 4 and 8.2),
    /// returning its content hash: id, labels, caps, intervals, and an envelope of version 3
    /// with a closed, non-null authority, no `confirmation`, an origin other than `unspecified`
    /// and `space`, `principal`, `agent`, `session`, `validFrom`, `validUntil`, `access`,
    /// `sensitivity` and any `contentHash` agreeing with the entry.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the first rule broken; [`StoreError::TooLarge`] for text
    /// over [`MAX_MEMORY_TEXT_BYTES`].
    pub fn check(&self, space: &str) -> Result<ContentHash> {
        let refuse = |rule: String| Err(StoreError::invalid(format!("memory write: {rule}")));
        check_memory_id(&self.id)?;
        if self.scope.space != space {
            return refuse("scope.space must be the store's space".into());
        }
        check_principal("scope.principal", &self.scope.principal)?;
        if let Some(project) = &self.scope.project {
            check_label("project", project)?;
        }
        if let Some(session) = &self.scope.session {
            check_label("session", session)?;
        }
        let subject_chars = self.subject.chars().count();
        if subject_chars == 0
            || subject_chars > MAX_MEMORY_SUBJECT_CHARS
            || self.subject.chars().any(|c| c.is_control() && c != '\t')
        {
            return refuse("subject is one line of 1 to 256 characters".into());
        }
        if self.text.len() > MAX_MEMORY_TEXT_BYTES {
            return Err(StoreError::TooLarge(format!(
                "memory text holds at most {MAX_MEMORY_TEXT_BYTES} bytes"
            )));
        }
        if self.text.contains('\0') {
            return refuse("text holds no NUL".into());
        }
        if self.tags.len() > MAX_MEMORY_TAGS
            || self.tags.iter().any(|t| {
                let n = t.chars().count();
                n == 0 || n > MAX_MEMORY_TAG_CHARS || t.chars().any(char::is_control)
            })
        {
            return refuse("at most 32 tags of 1 to 64 characters".into());
        }
        if self.flags.windows(2).any(|w| w[0] >= w[1]) {
            return refuse("flags are sorted, each once".into());
        }
        if self
            .valid_until
            .is_some_and(|until| until <= self.valid_from)
        {
            return refuse("validUntil must follow validFrom".into());
        }
        if self.supersedes.len() > MAX_SUPERSEDES {
            return refuse("an entry supersedes at most 16 records".into());
        }
        for target in &self.supersedes {
            check_memory_id(target)?;
            if *target == self.id {
                return refuse("a record cannot supersede itself".into());
            }
        }
        if self
            .renew
            .is_some_and(|r| r.ttl_ms <= 0 || r.max_ttl_ms <= 0)
        {
            return refuse("a renewal's TTLs are positive".into());
        }
        let hash = memory_content_hash(&self.subject, &self.text);
        self.check_envelope(space, &hash)?;
        Ok(hash)
    }

    fn check_envelope(&self, space: &str, hash: &ContentHash) -> Result<()> {
        let refuse = |rule: &str| {
            Err(StoreError::invalid(format!(
                "memory write: provenance envelope: {rule}"
            )))
        };
        let e = &self.envelope;
        if e.version != crate::envelope::MEMORY_ENVELOPE_VERSION {
            return refuse("a memory write uses envelope version 3");
        }
        let access = e.check(space)?;
        let Some(authority) = e.authority.as_deref() else {
            return refuse("authority is required; the memory store refuses null");
        };
        if Authority::parse(authority).is_none() {
            return refuse("authority is not of the closed set");
        }
        if e.confirmation.is_some() {
            return refuse("confirmation is filled only by confirm");
        }
        if access != self.access {
            return refuse("access must agree with the record");
        }
        if e.sensitivity != Some(self.sensitivity) {
            return refuse("sensitivity must agree with the record");
        }
        if e.principal.as_deref() != Some(self.scope.principal.as_str()) {
            return refuse("principal must be the record's");
        }
        if e.agent != self.scope.agent {
            return refuse("agent must be the record's");
        }
        if e.session != self.scope.session {
            return refuse("session must be the record's");
        }
        let instant = |text: &Option<String>| text.as_deref().map(parse_instant).transpose();
        if instant(&e.valid_from)? != Some(self.valid_from) {
            return refuse("validFrom must agree with the record");
        }
        if instant(&e.valid_until)? != self.valid_until {
            return refuse("validUntil must agree with the record");
        }
        if e.content_hash
            .as_deref()
            .is_some_and(|h| h != hash.as_str())
        {
            return refuse("contentHash must be the record's");
        }
        Ok(())
    }

    /// The entry's authority, once [`MemoryWrite::check`] has passed.
    #[must_use]
    pub fn authority(&self) -> Option<Authority> {
        self.envelope
            .authority
            .as_deref()
            .and_then(Authority::parse)
    }
}

impl MemoryBatch {
    /// The checks every backend makes on a batch before its transaction: 1 to
    /// [`MAX_MEMORY_BATCH`] entries, each passing [`MemoryWrite::check`], one principal and one
    /// authority across them, distinct ids, and well-formed keys. Returns the owner, the
    /// authority and each entry's content hash.
    ///
    /// # Errors
    /// As [`MemoryWrite::check`], and [`StoreError::Invalid`] for the batch rules.
    pub fn check(&self, space: &str) -> Result<(String, Authority, Vec<ContentHash>)> {
        if self.entries.is_empty() || self.entries.len() > MAX_MEMORY_BATCH {
            return Err(StoreError::invalid(
                "memory write: a batch holds 1 to 256 entries",
            ));
        }
        if let Some(key) = &self.idempotency {
            check_key("an idempotency key", key)?;
        }
        if let Some(key) = &self.capture_key {
            check_key("a capture key", key)?;
        }
        let mut hashes = Vec::with_capacity(self.entries.len());
        for entry in &self.entries {
            hashes.push(entry.check(space)?);
        }
        let first = &self.entries[0];
        let owner = first.scope.principal.clone();
        let authority = first
            .authority()
            .ok_or_else(|| StoreError::invalid("memory write: authority is required"))?;
        let mut ids = std::collections::BTreeSet::new();
        for entry in &self.entries {
            if entry.scope.principal != owner || entry.authority() != Some(authority) {
                return Err(StoreError::invalid(
                    "memory write: a batch has one principal and one authority",
                ));
            }
            if !ids.insert(entry.id.as_str()) {
                return Err(StoreError::invalid(
                    "memory write: each entry has its own id",
                ));
            }
        }
        Ok((owner, authority, hashes))
    }
}

impl Invalidate {
    /// The request's own checks: id, principal, note length.
    ///
    /// # Errors
    /// [`StoreError::Invalid`].
    pub fn check(&self) -> Result<()> {
        check_memory_id(&self.id)?;
        check_principal("by", &self.by)?;
        if self
            .note
            .as_ref()
            .is_some_and(|n| n.chars().count() > MAX_INVALIDATION_NOTE_CHARS)
        {
            return Err(StoreError::invalid(
                "an invalidation note holds at most 500 characters",
            ));
        }
        Ok(())
    }
}

impl Forget {
    /// The request's own checks: owner, selector shape.
    ///
    /// # Errors
    /// [`StoreError::Invalid`].
    pub fn check(&self) -> Result<()> {
        check_principal("owner", &self.owner)?;
        self.equivalents
            .iter()
            .try_for_each(|owner| check_principal("an equivalent owner", owner))?;
        match &self.selector {
            ForgetSelector::Ids(ids) => {
                if ids.is_empty() || ids.len() > MAX_FORGET_IDS {
                    return Err(StoreError::invalid("forget takes 1 to 100 ids"));
                }
                ids.iter().try_for_each(|id| check_memory_id(id))
            }
            ForgetSelector::Session(label) => check_label("session", label),
            ForgetSelector::Project(label) => check_label("project", label),
            ForgetSelector::Before(_) => Ok(()),
        }
    }
}

/// Check a page limit against its bound.
///
/// # Errors
/// [`StoreError::Invalid`] outside `1..=max`.
pub fn check_limit(what: &str, limit: u32, max: u32) -> Result<()> {
    if (1..=max).contains(&limit) {
        Ok(())
    } else {
        Err(StoreError::invalid(format!("{what}'s limit is 1 to {max}")))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{AsOf, ProjectMatch, PushFilter};
    use super::*;

    #[test]
    fn ids_labels_and_prefixes() {
        let id = derive_memory_id("main", "t", 0, 1, 2);
        assert!(check_memory_id(&id).is_ok(), "{id}");
        assert_ne!(id, derive_memory_id("main", "t", 1, 1, 2));
        assert!(check_memory_id("mem-ABCDEF000000000000000000").is_err());
        assert!(check_label("project", "afd").is_ok());
        assert!(check_label("project", "../x").is_err());
        assert!(check_label("project", &"a".repeat(129)).is_err());
        assert!(capture_key_under("h:s:w1", "h:s:w1"));
        assert!(!capture_key_under("h:s:w1", "h:s:w10"));
        assert!(capture_key_under("h:s:", "h:s:w10"));
        assert_eq!(capture_session_prefix("h:s:w3").as_deref(), Some("h:s:"));
        assert_eq!(capture_session_prefix("h:s"), None);
    }

    #[test]
    fn hash_prefixes_need_sixteen_digits() {
        let hash = memory_content_hash("s", "t");
        let hex = &hash.as_str()[7..];
        assert!(content_hash_prefix_matches(&hash, &hex[..16]));
        assert!(content_hash_prefix_matches(&hash, hash.as_str()));
        assert!(!content_hash_prefix_matches(&hash, &hex[..15]));
        assert!(!content_hash_prefix_matches(&hash, "0000000000000000"));
    }

    #[test]
    fn the_push_rule() {
        let push = PushFilter {
            caller: "human:ada".into(),
            own: vec![Authority::Person, Authority::Transcript],
            foreign: vec![Authority::Person],
            unset_project: vec![Authority::Person],
        };
        let named = ProjectMatch::ExactOrUnset("afd".into());
        assert!(push.admits(
            "human:ada",
            Authority::Transcript,
            Some("afd"),
            &named,
            false
        ));
        assert!(!push.admits("human:ada", Authority::Transcript, None, &named, false));
        assert!(push.admits(
            "human:ada",
            Authority::Transcript,
            None,
            &ProjectMatch::Any,
            false
        ));
        assert!(!push.admits(
            "human:bo",
            Authority::Transcript,
            Some("afd"),
            &named,
            false
        ));
        assert!(push.admits("human:bo", Authority::Person, None, &named, false));
        assert!(!push.admits("human:ada", Authority::Person, Some("afd"), &named, true));
    }

    #[test]
    fn intervals_are_half_open() {
        let as_of = AsOf::at(10);
        assert!(as_of.matches((10, None), (10, Some(11))));
        assert!(!as_of.matches((10, Some(10)), (0, None)));
        assert!(!as_of.matches((0, None), (0, Some(10))));
        assert!(!as_of.matches((11, None), (0, None)));
    }
}
