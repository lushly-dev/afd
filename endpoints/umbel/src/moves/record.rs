//! Signed `store-move.v1` record model, HMAC-SHA256 signing/verification under the keyring's
//! `attest` key, per-space cross-backend move lock, and testkit crash points (phase 6
//! specification, sections 2.3 and 6.3; D144).

#[cfg(feature = "store-postgres")]
use std::fs::{self, File, OpenOptions};
#[cfg(any(feature = "store-postgres", feature = "testkit"))]
use std::path::Path;
#[cfg(feature = "store-postgres")]
use std::time::{Duration, Instant};

#[cfg(feature = "store-postgres")]
use serde::{Deserialize, Serialize};
#[cfg(feature = "store-postgres")]
use serde_json::Value;
#[cfg(feature = "store-postgres")]
use umbel_store::{StoreError, canonical_json};

#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{StoredMoveRecord, attest_mac, encode_hex, verify_attest_mac};

/// Move record schema version (`store-move.v1.json`).
#[cfg(feature = "store-postgres")]
pub(crate) const MOVE_RECORD_VERSION: u32 = 1;

/// Lifecycle state of one space move (D144, section 6.3).
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MoveState {
    Copying,
    Verified,
    Switched,
    Retired,
    Aborted,
}

#[cfg(feature = "store-postgres")]
impl MoveState {
    #[must_use]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Copying => "copying",
            Self::Verified => "verified",
            Self::Switched => "switched",
            Self::Retired => "retired",
            Self::Aborted => "aborted",
        }
    }
}

/// Source or target end of a move (`$defs.end` in `store-move.v1.json`).
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MoveEnd {
    pub(crate) backend: String,
    pub(crate) store_id: String,
}

/// Document and memory head revisions at freeze (`heads` in `store-move.v1.json`).
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MoveHeads {
    pub(crate) documents: u64,
    pub(crate) memory: u64,
}

/// Signed `store-move.v1` record (D144, sections 2.3 and 6.3).
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MoveRecord {
    pub(crate) version: u32,
    pub(crate) id: String,
    pub(crate) space: String,
    pub(crate) from: MoveEnd,
    pub(crate) to: MoveEnd,
    pub(crate) digest: String,
    pub(crate) heads: MoveHeads,
    pub(crate) state: MoveState,
    pub(crate) frozen_at: String,
    pub(crate) copied_at: Option<String>,
    pub(crate) switched_at: Option<String>,
    pub(crate) retired_at: Option<String>,
    pub(crate) mac: String,
}

/// Generate a fresh move identifier (`mv-<32 lowercase hex chars>`).
#[cfg(feature = "store-postgres")]
pub(crate) fn generate_move_id() -> Result<String, StoreError> {
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw)
        .map_err(|e| StoreError::Io(format!("random source for move id: {e}")))?;
    Ok(format!("mv-{}", encode_hex(&raw)))
}

#[cfg(feature = "store-postgres")]
impl MoveRecord {
    /// Compute HMAC-SHA256 over the canonical JSON of every field except `mac`, stamp `self.mac`,
    /// and return the raw 32-byte tag (for `umbel_meta.moves.mac`).
    pub(crate) fn sign(&mut self, attest_key: &[u8; 32]) -> Result<Vec<u8>, StoreError> {
        self.validate_shape()?;
        let mut val = serde_json::to_value(&*self)
            .map_err(|e| StoreError::Corrupt(format!("move record json: {e}")))?;
        let obj = val
            .as_object_mut()
            .ok_or_else(|| StoreError::Corrupt("move record is not a JSON object".to_owned()))?;
        obj.remove("mac");
        let canonical = canonical_json(&val);
        let tag = attest_mac(attest_key, canonical.as_bytes());
        self.mac = format!("hmac-sha256:{}", encode_hex(&tag));
        Ok(tag.to_vec())
    }

    /// Serialize this signed record to canonical JSON bytes.
    #[cfg(any(test, feature = "store-embedded"))]
    pub(crate) fn to_signed_json_bytes(&self) -> Result<Vec<u8>, StoreError> {
        let val = serde_json::to_value(self)
            .map_err(|e| StoreError::Corrupt(format!("move record json: {e}")))?;
        Ok(canonical_json(&val).into_bytes())
    }

    /// Build a [`StoredMoveRecord`] row for `umbel_meta.moves`.
    ///
    /// Per sections 4.3 and 4.12 ("Not the space ids"), the PostgreSQL `record_json` column omits
    /// the plain `"space"` field so readers of the content database cannot recover space ids from
    /// `umbel_meta.moves` or join them to `space_lookup` / schema names. The HMAC-SHA256 tag in
    /// `mac` still authenticates the full record including `"space"`; [`Self::verify_pg_row`]
    /// re-inserts the caller's expected space id before verifying the MAC.
    pub(crate) fn to_pg_row(
        &self,
        space_lookup: Vec<u8>,
        raw_mac: Vec<u8>,
        updated_at: i64,
    ) -> Result<StoredMoveRecord, StoreError> {
        let mut val = serde_json::to_value(self)
            .map_err(|e| StoreError::Corrupt(format!("move record json: {e}")))?;
        let obj = val
            .as_object_mut()
            .ok_or_else(|| StoreError::Corrupt("move record is not a JSON object".to_owned()))?;
        obj.remove("space");
        Ok(StoredMoveRecord {
            move_id: self.id.clone(),
            space_lookup,
            state: self.state.as_str().to_owned(),
            record_json: canonical_json(&val).into_bytes(),
            mac: raw_mac,
            updated_at,
        })
    }

    /// Parse `json_bytes`, validate schema constraints, and verify `mac` under `attest_key`
    /// (failing closed with [`StoreError::Corrupt`] on any schema, MAC, or raw-tag mismatch).
    #[cfg(any(test, feature = "store-embedded"))]
    pub(crate) fn parse_and_verify(
        json_bytes: &[u8],
        expected_raw_mac: Option<&[u8]>,
        attest_key: &[u8; 32],
    ) -> Result<Self, StoreError> {
        let val: Value = serde_json::from_slice(json_bytes)
            .map_err(|e| StoreError::Corrupt(format!("move record JSON is malformed: {e}")))?;
        Self::verify_value(val, expected_raw_mac, attest_key)
    }

    fn verify_value(
        val: Value,
        expected_raw_mac: Option<&[u8]>,
        attest_key: &[u8; 32],
    ) -> Result<Self, StoreError> {
        let obj = val
            .as_object()
            .ok_or_else(|| StoreError::Corrupt("move record must be a JSON object".to_owned()))?;

        let raw_mac = decode_mac_field(obj)?;
        if let Some(col_mac) = expected_raw_mac
            && (col_mac.len() != 32 || col_mac != raw_mac.as_slice())
        {
            return Err(StoreError::Corrupt(
                "umbel_meta.moves.mac column disagrees with record_json mac".to_owned(),
            ));
        }

        let mut unsigned = obj.clone();
        unsigned.remove("mac");
        let canonical = canonical_json(&Value::Object(unsigned));
        verify_attest_mac(attest_key, canonical.as_bytes(), &raw_mac).map_err(|_| {
            StoreError::Corrupt(
                "move record MAC verification failed under the keyring attest key".to_owned(),
            )
        })?;

        let record: Self = serde_json::from_value(val)
            .map_err(|e| StoreError::Corrupt(format!("move record shape invalid: {e}")))?;
        record.validate_shape()?;
        Ok(record)
    }

    /// Verify a [`StoredMoveRecord`] row from `umbel_meta.moves`, re-inserting `expected_space`
    /// before verifying the MAC (since PostgreSQL rows omit plaintext `"space"` per §§4.3/4.12)
    /// and asserting every plain database column agrees with the signed JSON payload.
    pub(crate) fn verify_pg_row(
        row: &StoredMoveRecord,
        expected_space: &str,
        expected_space_lookup: &[u8],
        attest_key: &[u8; 32],
    ) -> Result<Self, StoreError> {
        let mut val: Value = serde_json::from_slice(&row.record_json)
            .map_err(|e| StoreError::Corrupt(format!("move record JSON is malformed: {e}")))?;
        let obj = val
            .as_object_mut()
            .ok_or_else(|| StoreError::Corrupt("move record must be a JSON object".to_owned()))?;
        if obj.contains_key("space") {
            return Err(StoreError::Corrupt(
                "umbel_meta.moves.record_json must not store plaintext space id".to_owned(),
            ));
        }
        obj.insert("space".to_owned(), Value::String(expected_space.to_owned()));
        let record = Self::verify_value(val, Some(&row.mac), attest_key)?;
        if row.move_id != record.id {
            return Err(StoreError::Corrupt(
                "umbel_meta.moves.move_id disagrees with signed record_json.id".to_owned(),
            ));
        }
        if row.state != record.state.as_str() {
            return Err(StoreError::Corrupt(
                "umbel_meta.moves.state disagrees with signed record_json.state".to_owned(),
            ));
        }
        if row.space_lookup.as_slice() != expected_space_lookup {
            return Err(StoreError::Corrupt(
                "umbel_meta.moves.space_lookup disagrees with space".to_owned(),
            ));
        }
        Ok(record)
    }

    /// Validate `store-move.v1.json` structural invariants (version, patterns, and `allOf`
    /// timestamp rules).
    pub(crate) fn validate_shape(&self) -> Result<(), StoreError> {
        if self.version != MOVE_RECORD_VERSION {
            return Err(StoreError::Corrupt(format!(
                "unsupported move record version {}",
                self.version
            )));
        }
        if !is_valid_move_id(&self.id) {
            return Err(StoreError::Corrupt(format!(
                "invalid move record id `{}`",
                self.id
            )));
        }
        if !umbel_store::is_slug(&self.space) {
            return Err(StoreError::Corrupt(format!(
                "invalid move record space `{}`",
                self.space
            )));
        }
        if !umbel_store::is_slug(&self.from.backend) || !umbel_store::is_slug(&self.to.backend) {
            return Err(StoreError::Corrupt(
                "move record backend id is not a valid slug".to_owned(),
            ));
        }
        if !is_valid_store_id(&self.from.store_id) || !is_valid_store_id(&self.to.store_id) {
            return Err(StoreError::Corrupt(
                "move record storeId is invalid".to_owned(),
            ));
        }
        if !is_sha256_prefixed(&self.digest) {
            return Err(StoreError::Corrupt(
                "move record digest must be sha256:<64 hex>".to_owned(),
            ));
        }
        if !is_utc_millis(&self.frozen_at) {
            return Err(StoreError::Corrupt(
                "move record frozenAt is not UTC-millisecond RFC 3339".to_owned(),
            ));
        }
        for ts in [&self.copied_at, &self.switched_at, &self.retired_at]
            .into_iter()
            .flatten()
        {
            if !is_utc_millis(ts) {
                return Err(StoreError::Corrupt(
                    "move record timestamp is not UTC-millisecond RFC 3339".to_owned(),
                ));
            }
        }
        let ok_state = match self.state {
            MoveState::Copying => {
                self.copied_at.is_none() && self.switched_at.is_none() && self.retired_at.is_none()
            }
            MoveState::Verified => {
                self.copied_at.is_some() && self.switched_at.is_none() && self.retired_at.is_none()
            }
            MoveState::Switched => {
                self.copied_at.is_some() && self.switched_at.is_some() && self.retired_at.is_none()
            }
            MoveState::Retired => {
                self.copied_at.is_some() && self.switched_at.is_some() && self.retired_at.is_some()
            }
            MoveState::Aborted => self.switched_at.is_none() && self.retired_at.is_none(),
        };
        if !ok_state {
            return Err(StoreError::Corrupt(format!(
                "move record timestamps do not match state `{}`",
                self.state.as_str()
            )));
        }
        Ok(())
    }
}

#[cfg(feature = "store-postgres")]
fn decode_mac_field(obj: &serde_json::Map<String, Value>) -> Result<[u8; 32], StoreError> {
    let raw = obj
        .get("mac")
        .and_then(Value::as_str)
        .ok_or_else(|| StoreError::Corrupt("move record missing mac field".to_owned()))?;
    let hex = raw
        .strip_prefix("hmac-sha256:")
        .ok_or_else(|| StoreError::Corrupt("move record mac missing hmac-sha256: prefix".into()))?;
    if hex.len() != 64
        || !hex
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(StoreError::Corrupt(
            "move record mac must be 64 lowercase hex characters".to_owned(),
        ));
    }
    let mut out = [0u8; 32];
    let (chunks, _) = hex.as_bytes().as_chunks::<2>();
    for (idx, chunk) in chunks.iter().enumerate() {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out[idx] = (hi << 4) | lo;
    }
    Ok(out)
}

#[cfg(feature = "store-postgres")]
fn hex_nibble(b: u8) -> Result<u8, StoreError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        _ => Err(StoreError::Corrupt("invalid hex digit in mac".to_owned())),
    }
}

#[cfg(feature = "store-postgres")]
fn is_valid_move_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("mv-") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(feature = "store-postgres")]
fn is_valid_store_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

#[cfg(feature = "store-postgres")]
fn is_sha256_prefixed(digest: &str) -> bool {
    let Some(hex) = digest.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64
        && hex
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[cfg(feature = "store-postgres")]
pub(crate) fn is_utc_millis(ts: &str) -> bool {
    // Matches `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$`
    let b = ts.as_bytes();
    b.len() == 24
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b'T'
        && b[13] == b':'
        && b[16] == b':'
        && b[19] == b'.'
        && b[23] == b'Z'
        && [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18, 20, 21, 22]
            .into_iter()
            .all(|i| b[i].is_ascii_digit())
        && chrono::DateTime::parse_from_rfc3339(ts).is_ok()
}

/// Parse an RFC 3339 UTC timestamp into Unix epoch milliseconds.
#[cfg(feature = "store-postgres")]
pub(crate) fn parse_rfc3339_ms(ts: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// Format Unix epoch milliseconds as canonical `YYYY-MM-DDTHH:MM:SS.sssZ`.
#[cfg(feature = "store-postgres")]
pub(crate) fn format_utc_millis(ms: i64) -> String {
    umbel_store::memory::format_instant(ms)
}

/// Current wall-clock time in Unix epoch milliseconds.
#[cfg_attr(
    not(any(feature = "store-embedded", feature = "store-postgres")),
    allow(dead_code)
)]
#[must_use]
pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Per-space OS advisory lock (`<workspace>/state/locks/move-<space>.lock`, mode `0600` inside a
/// `0700` directory) serializing `store-move`, `store-move-abort`, open-time roll-forward, and the
/// `spaces.moves` doctor check across processes.
#[cfg(feature = "store-postgres")]
pub(crate) struct MoveLock {
    file: File,
}

#[cfg(feature = "store-postgres")]
impl Drop for MoveLock {
    /// Unlock before the file closes so a child forked from another thread cannot hold the flock
    /// until it execs (#4635), and so Windows releases the lock immediately.
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

#[cfg(feature = "store-postgres")]
impl MoveLock {
    /// Acquire an exclusive advisory lock for `space` within `timeout`, returning `StoreError::Busy`
    /// if the lock cannot be taken in time.
    pub(crate) fn lock_exclusive(
        workspace_root: &Path,
        space: &str,
        timeout: Duration,
    ) -> Result<Self, StoreError> {
        let locks_dir = workspace_root.join("state").join("locks");
        fs::create_dir_all(&locks_dir)
            .map_err(|e| StoreError::Io(format!("create locks dir: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&locks_dir, fs::Permissions::from_mode(0o700));
        }
        let path = locks_dir.join(format!("move-{space}.lock"));
        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts
            .open(&path)
            .map_err(|e| StoreError::Io(format!("open move lock: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        let deadline = Instant::now() + timeout;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { file }),
                Err(fs::TryLockError::WouldBlock) => {
                    if Instant::now() >= deadline {
                        return Err(StoreError::Busy);
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(fs::TryLockError::Error(e)) => {
                    return Err(StoreError::Io(format!("lock move-{space}: {e}")));
                }
            }
        }
    }
}

/// Abort the process when `UMBEL_TEST_CRASH_AT` equals `point` (compiled in only under `testkit`).
#[cfg(feature = "store-postgres")]
#[inline]
pub(crate) fn crash_point(point: &str) {
    #[cfg(feature = "testkit")]
    if std::env::var("UMBEL_TEST_CRASH_AT").ok().as_deref() == Some(point) {
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), "UMBEL-CRASH-AT {point}");
        let _ = std::io::stderr().flush();
        #[cfg(feature = "mounted")]
        let _ = umbel_process::disable_core_dumps();
        std::process::abort();
    }
    let _ = point;
}

#[cfg(feature = "testkit")]
type PauseHookMap =
    std::collections::HashMap<(std::path::PathBuf, String), Box<dyn FnOnce() + Send>>;

#[cfg(feature = "testkit")]
fn pause_hooks() -> &'static std::sync::Mutex<PauseHookMap> {
    static HOOKS: std::sync::OnceLock<std::sync::Mutex<PauseHookMap>> = std::sync::OnceLock::new();
    HOOKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Register a one-shot in-process testkit hook invoked at `pause_point_ws(workspace_root, point)`
/// (keyed by canonical workspace root + point name so parallel tests never collide, `#257`).
#[cfg(feature = "testkit")]
pub fn register_move_pause_hook(
    workspace_root: &Path,
    point: &str,
    hook: Box<dyn FnOnce() + Send>,
) {
    let key = (
        workspace_root
            .canonicalize()
            .unwrap_or_else(|_| workspace_root.to_path_buf()),
        point.to_owned(),
    );
    if let Ok(mut map) = pause_hooks().lock() {
        map.insert(key, hook);
    }
}

/// Like [`pause_point`], additionally firing any in-process testkit hook registered for
/// `(workspace_root, point)`.
#[cfg(feature = "store-postgres")]
pub(crate) fn pause_point_ws(workspace_root: &Path, point: &str) {
    #[cfg(feature = "testkit")]
    {
        let key = (
            workspace_root
                .canonicalize()
                .unwrap_or_else(|_| workspace_root.to_path_buf()),
            point.to_owned(),
        );
        let hook = pause_hooks()
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&key));
        if let Some(f) = hook {
            f();
        }
    }
    let _ = workspace_root;
    pause_point(point);
}

/// Deterministic test synchronization barrier: when `UMBEL_TEST_MOVE_PAUSE_POINT` matches `point`
/// and `UMBEL_TEST_MOVE_PAUSE_DIR` is set, writes `<dir>/<point>.ready` and waits (up to 20s) for
/// `<dir>/<point>.go` to appear (compiled in only under `testkit`).
#[cfg(feature = "store-postgres")]
#[inline]
pub(crate) fn pause_point(point: &str) {
    #[cfg(feature = "testkit")]
    if std::env::var("UMBEL_TEST_MOVE_PAUSE_POINT").ok().as_deref() == Some(point)
        && let Ok(dir) = std::env::var("UMBEL_TEST_MOVE_PAUSE_DIR")
    {
        let dir_path = std::path::PathBuf::from(dir);
        let ready = dir_path.join(format!("{point}.ready"));
        let go = dir_path.join(format!("{point}.go"));
        let _ = fs::write(&ready, b"ready\n");
        let deadline = Instant::now() + Duration::from_secs(20);
        while !go.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            go.exists(),
            "test pause point `{point}` timed out waiting for `{}`",
            go.display()
        );
    }
    let _ = point;
}

/// Extract the bound `move_id` from a move-bound `store_id` (`mv:<move_id>:<rand_hex>`), if any.
#[cfg(feature = "store-embedded")]
#[must_use]
pub(crate) fn parse_move_bound_store_id(store_id: &str) -> Option<&str> {
    let rest = store_id.strip_prefix("mv:")?;
    let (move_id, suffix) = rest.rsplit_once(':')?;
    if !move_id.starts_with("mv-") || suffix.is_empty() {
        return None;
    }
    Some(move_id)
}

#[cfg(all(test, feature = "store-postgres"))]
mod tests {
    use super::*;

    #[test]
    fn sign_and_verify_roundtrips_and_rejects_tamper() {
        let key = [0x42u8; 32];
        let mut rec = MoveRecord {
            version: 1,
            id: "mv-0123456789abcdef0123456789abcdef".to_owned(),
            space: "alpha".to_owned(),
            from: MoveEnd {
                backend: "embedded".to_owned(),
                store_id: "src-store-1".to_owned(),
            },
            to: MoveEnd {
                backend: "pg1".to_owned(),
                store_id: "dst-store-2".to_owned(),
            },
            digest: format!("sha256:{}", "a".repeat(64)),
            heads: MoveHeads {
                documents: 4,
                memory: 2,
            },
            state: MoveState::Verified,
            frozen_at: "2026-12-01T12:00:00.000Z".to_owned(),
            copied_at: Some("2026-12-01T12:00:05.000Z".to_owned()),
            switched_at: None,
            retired_at: None,
            mac: String::new(),
        };
        let raw_mac = rec.sign(&key).expect("sign");
        let bytes = rec.to_signed_json_bytes().expect("serialize");
        let verified = MoveRecord::parse_and_verify(&bytes, Some(&raw_mac), &key).expect("verify");
        assert_eq!(verified, rec);

        // Flipping a byte in the raw MAC column fails with Corrupt.
        let mut bad_mac = raw_mac.clone();
        bad_mac[0] ^= 0xff;
        assert!(matches!(
            MoveRecord::parse_and_verify(&bytes, Some(&bad_mac), &key),
            Err(StoreError::Corrupt(_))
        ));

        // Tampering the JSON state without re-signing fails with Corrupt.
        let tampered = String::from_utf8(bytes)
            .expect("utf8")
            .replace("\"verified\"", "\"switched\"");
        assert!(matches!(
            MoveRecord::parse_and_verify(tampered.as_bytes(), Some(&raw_mac), &key),
            Err(StoreError::Corrupt(_))
        ));
        // PostgreSQL wire format (§§4.3 & 4.12): `record_json` omits plaintext `"space"`,
        // `verify_pg_row` succeeds for `"alpha"`, fails for any other space id (MAC mismatch),
        // and rejects any PG row carrying plaintext `"space"`.
        let sl = vec![0x77u8; 32];
        let pg_row = rec
            .to_pg_row(sl.clone(), raw_mac.clone(), 1_700_000_000_000)
            .expect("to_pg_row");
        let pg_json_str = String::from_utf8(pg_row.record_json.clone()).expect("utf8");
        assert!(
            !pg_json_str.contains("\"space\"") && !pg_json_str.contains("alpha"),
            "PG record_json must not leak plaintext space id: {pg_json_str}"
        );
        let pg_verified =
            MoveRecord::verify_pg_row(&pg_row, "alpha", &sl, &key).expect("verify_pg_row");
        assert_eq!(pg_verified, rec);
        assert!(
            matches!(
                MoveRecord::verify_pg_row(&pg_row, "beta", &sl, &key),
                Err(StoreError::Corrupt(_))
            ),
            "verify_pg_row with wrong space must fail MAC verification"
        );
        let mut leaky_row = pg_row.clone();
        leaky_row.record_json = rec.to_signed_json_bytes().expect("full json");
        assert!(
            matches!(
                MoveRecord::verify_pg_row(&leaky_row, "alpha", &sl, &key),
                Err(StoreError::Corrupt(_))
            ),
            "verify_pg_row must reject PG rows carrying plaintext space id"
        );
    }

    #[test]
    fn example_schema_file_parses() {
        let raw = include_str!("../../schemas/examples/store-move.v1.json");
        let rec: MoveRecord = serde_json::from_str(raw).expect("parse example move record");
        rec.validate_shape()
            .expect("example satisfies schema rules");
    }

    #[cfg(all(unix, feature = "store-postgres"))]
    #[test]
    fn a_dropped_move_lock_is_free_while_another_thread_spawns() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};

        struct Stop(Arc<AtomicBool>);
        impl Drop for Stop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let stop = Stop(Arc::new(AtomicBool::new(false)));
        let spawner = std::thread::spawn({
            let stop = Arc::clone(&stop.0);
            move || {
                let mut spawned = 0_u32;
                while !stop.load(Ordering::Relaxed) {
                    if std::process::Command::new("true").status().is_ok() {
                        spawned += 1;
                    }
                }
                spawned
            }
        });
        let lock_path = dir.path().join("state/locks/move-main.lock");
        let mut held_after_drop = 0;
        for _ in 0..2_000 {
            let guard = MoveLock::lock_exclusive(dir.path(), "main", Duration::from_secs(5))
                .expect("acquire move lock");
            drop(guard);
            let probe = OpenOptions::new().read(true).open(&lock_path).unwrap();
            match probe.try_lock_shared() {
                Ok(()) => {
                    let _ = probe.unlock();
                }
                Err(fs::TryLockError::WouldBlock) => {
                    held_after_drop += 1;
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while matches!(probe.try_lock_shared(), Err(fs::TryLockError::WouldBlock)) {
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::yield_now();
                    }
                    let _ = probe.unlock();
                }
                Err(fs::TryLockError::Error(err)) => panic!("probe move lock: {err}"),
            }
        }
        drop(stop);
        assert!(spawner.join().unwrap() > 0, "no child was spawned");
        assert_eq!(held_after_drop, 0, "drops whose lock was still held");
    }
}
