//! State shared by every process that serves one workspace behind one URL (phase 5 specification,
//! section 10.2; D126), in `state/shared/`.
//!
//! Each store is behind a trait, so that phase 6 can put a networked backend behind the same
//! calls. Phase 5 step 2a adds the limit counters the per-IP limit needs ([`limits`]); step 3
//! adds their byte counters for the read limit ([`read_limit`]) and the nonce store
//! ([`nonces`]: approval nonces and relay evidence now, gateway `jti`s in step 4 and spent person
//! decisions in step 5), person decisions (`person.sqlite3`, step 5, [`person`]) and tasks
//! (`tasks.sqlite3`, step 8, [`tasks`]: AFD's own `TaskStore` trait), and usage events
//! (`state/usage/usage.sqlite3`, step 9, [`usage`]; D122 keeps them in `state/usage/`). A wait past
//! `store.lock_timeout_ms` is [`codes::WORKSPACE_SHARED_TIMEOUT`], retryable, and the request it
//! served fails closed (a task store's, as AFD's `TaskStoreError::Unavailable`).

pub(crate) mod limits;
pub(crate) mod nonces;
pub(crate) mod person;
mod person_embedded;
pub(crate) mod read_limit;
pub(crate) mod tasks;
pub(crate) mod usage;

use crate::positions::hmac_sha256;

/// The codes a shared store's failure carries.
pub(crate) mod codes {
    /// A shared store's lock wait passed `store.lock_timeout_ms` (section 10.5): retryable, and the
    /// request fails closed.
    pub(crate) const WORKSPACE_SHARED_TIMEOUT: &str = "WORKSPACE_SHARED_TIMEOUT";
}

/// Why a shared store could not answer. Either way the request it served fails closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SharedError {
    /// Another process held the store past `store.lock_timeout_ms`.
    Timeout {
        /// The store's name, `details.store` (`limits`).
        store: &'static str,
    },
    /// The store failed otherwise: its file is unreadable, damaged or on a full disk. The message
    /// is for the log only.
    Failed {
        /// The store's name.
        store: &'static str,
        /// What failed, for the log.
        message: String,
    },
}

/// Map an [`umbel_store::state::StateError`] from a backend state store into [`SharedError`].
pub(crate) fn from_state_error(
    default_store: &'static str,
    error: umbel_store::state::StateError,
) -> SharedError {
    use umbel_store::state::StateError;
    match error {
        StateError::Timeout { store } => SharedError::Timeout { store },
        StateError::Unavailable { store, message, .. }
        | StateError::Corrupt { store, message }
        | StateError::Failed { store, message } => SharedError::Failed { store, message },
        StateError::Invalid(message) | StateError::Conflict(message) => SharedError::Failed {
            store: default_store,
            message,
        },
        other => SharedError::Failed {
            store: default_store,
            message: other.to_string(),
        },
    }
}

/// `<label>:` and the lowercase hex HMAC-SHA256 under `key` of `parts`, each prefixed by its
/// length: a limit counter's name, which identifies one caller to every process holding the
/// workspace's key and to nothing else, so the shared store holds no identifier a dictionary
/// could recover.
pub(crate) fn keyed_name(label: &str, key: &[u8], parts: &[&str]) -> String {
    let mut message = Vec::new();
    for part in parts {
        message.extend_from_slice(&(part.len() as u64).to_be_bytes());
        message.extend_from_slice(part.as_bytes());
    }
    let hex: String = hmac_sha256(key, &message)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("{label}:{hex}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn hmac_follows_rfc_4231() {
        assert_eq!(
            hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Test case 6: a key longer than the block.
        assert_eq!(
            hex(&hmac_sha256(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn keyed_names_depend_on_the_key_and_on_how_the_parts_split() {
        let one = keyed_name("t", b"k", &["ab", "c"]);
        assert_eq!(one, keyed_name("t", b"k", &["ab", "c"]));
        assert_ne!(one, keyed_name("t", b"j", &["ab", "c"]));
        assert_ne!(one, keyed_name("t", b"k", &["a", "bc"]));
        assert!(one.starts_with("t:") && one.len() == 2 + 64);
    }
}
