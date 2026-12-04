//! 2-phase linearizable preflight coalescing and authenticated certification-report digest
//! memoization for [`super::postgres::PgBackendHub`].
//!
//! Under high concurrency (e.g. 64 concurrent callers across two shared instances), running
//! `backend_certification_check` independently on every caller saturates the PostgreSQL connection
//! pool and repeatedly parses/canonicalizes the ~100 KiB JSON conformance report. Both helpers
//! preserve strict fail-closed linearizability with zero stale TTL:
//! - [`PreflightCoalescer`] never serves an arriving caller from a round that started before the
//!   caller arrived; waiters join `next_waiters` and are answered by a subsequent live round.
//! - [`VerifiedCertMemo`] still queries `umbel_meta.certifications` and the keyring `attest` key
//!   live, and reuses a verified [`VerifiedCertification`] ONLY when the full SHA-256 digest over
//!   every database column, `report_json`, `mac`, live server identity, `required_scope`, and
//!   `attest` key matches byte-for-byte.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use umbel_store::conformance::CertificationScope;
use umbel_store::{ServerInfo, StoreError};
use umbel_store_postgres::{KeyringSeparationReport, PgPool, StoredCertification};

use super::CertError;
use super::cert::VerifiedCertification;
use super::postgres::{PgBackendHub, is_keyring_unavailable_store_error};
use crate::store::codes;
use crate::workspace::{KeyringConfig, SpaceId};

/// Probe content cluster identity with separation-specific runtime-role diagnostics.
pub(crate) fn probe_content_info_for_separation(
    content_pool: &PgPool,
) -> Result<ServerInfo, StoreError> {
    content_pool.probe_server_info().map_err(|err| match err {
        StoreError::Invalid(msg) => StoreError::Invalid(format!(
            "content cluster cannot read pg_control_system() under runtime role `{}` ({msg}); \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{}\"`",
            content_pool.config().user(),
            content_pool.config().user()
        )),
        other => other,
    })
}

/// Probe keyring cluster identity with `KEYRING_UNAVAILABLE` tagging on outages.
pub(crate) fn probe_keyring_info_for_separation(
    keyring_pool: &PgPool,
) -> Result<ServerInfo, StoreError> {
    keyring_pool.probe_server_info().map_err(|err| match err {
        err @ StoreError::Unavailable { .. } => {
            StoreError::Invalid(format!("{}: {err}", codes::KEYRING_UNAVAILABLE))
        }
        StoreError::Invalid(msg) => StoreError::Invalid(format!(
            "keyring cluster cannot read pg_control_system() under runtime role `{}` ({msg}); \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{}\"`",
            keyring_pool.config().user(),
            keyring_pool.config().user()
        )),
        other => other,
    })
}

/// Compare already-probed content and keyring [`ServerInfo`] for cluster separation.
pub(crate) fn compare_separation(
    content_info: &ServerInfo,
    keyring_info: &ServerInfo,
) -> Result<KeyringSeparationReport, StoreError> {
    if content_info.system_identifier.trim().is_empty()
        || keyring_info.system_identifier.trim().is_empty()
    {
        return Err(StoreError::Invalid(
            "pg_control_system() returned an empty system_identifier; \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO <runtime_role>`"
                .to_owned(),
        ));
    }
    if content_info.system_identifier == keyring_info.system_identifier {
        return Err(StoreError::Invalid(format!(
            "keyring cluster and content cluster share system_identifier `{}`: \
             the keyring must live on a separate PostgreSQL cluster (section 4.7)",
            content_info.system_identifier
        )));
    }
    Ok(KeyringSeparationReport {
        content_system_id: content_info.system_identifier.clone(),
        keyring_system_id: keyring_info.system_identifier.clone(),
    })
}

/// Check runtime-role keyring cluster separation reusing an already-probed `content_info` so
/// `verify_backend` never probes the content cluster twice.
pub(crate) fn check_separation_with_content_info(
    content_info: &ServerInfo,
    keyring_pool: &PgPool,
) -> Result<KeyringSeparationReport, StoreError> {
    let keyring_info = probe_keyring_info_for_separation(keyring_pool)?;
    compare_separation(content_info, &keyring_info)
}

/// Round-local lazy slot caching the single live durable `attest` key lookup for one preflight
/// round so multiple backends in one round never re-read `attest`.
pub(crate) type LiveAttestSlot = Option<Result<zeroize::Zeroizing<[u8; 32]>, StoreError>>;

/// Key identifying one coalesced command backend preflight check.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct PreflightKey {
    /// Whether to enforce runtime-role keyring separation across all declared PostgreSQL backends
    /// in declaration order BEFORE certification checks.
    pub(crate) check_declared_separation: bool,
    /// State backend to verify at `Full` scope, if applicable.
    pub(crate) state_backend: Option<String>,
    /// Deduplicated space backends (in order) to verify at `Space` scope.
    pub(crate) space_backends: Vec<String>,
}

enum PreflightTurn {
    Done(Result<(), CertError>),
    Lead(Vec<SyncSender<PreflightTurn>>),
}

#[derive(Default)]
struct PreflightSlot {
    next_waiters: Vec<SyncSender<PreflightTurn>>,
}

type PreflightMap = Arc<Mutex<HashMap<PreflightKey, PreflightSlot>>>;

/// 2-phase linearizable round coalescer for backend preflight checks.
#[derive(Clone, Default)]
pub(crate) struct PreflightCoalescer {
    slots: PreflightMap,
}

struct PreflightLeadGuard<'a> {
    slots: &'a PreflightMap,
    key: &'a PreflightKey,
    followers: Vec<SyncSender<PreflightTurn>>,
    finished: bool,
}

fn handoff_or_remove(slots: &PreflightMap, key: &PreflightKey) {
    loop {
        let next = {
            let mut map = slots
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(slot) = map.get_mut(key) else {
                return;
            };
            let next = std::mem::take(&mut slot.next_waiters);
            if next.is_empty() {
                map.remove(key);
                return;
            }
            next
        };
        for i in 0..next.len() {
            if next[i]
                .send(PreflightTurn::Lead(next[i + 1..].to_vec()))
                .is_ok()
            {
                return;
            }
        }
    }
}

impl Drop for PreflightLeadGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let err = CertError::Other(StoreError::Unavailable { retryable: true });
        for tx in self.followers.drain(..) {
            let _ = tx.send(PreflightTurn::Done(Err(err.clone())));
        }
        handoff_or_remove(self.slots, self.key);
    }
}

impl PreflightCoalescer {
    pub(crate) fn run(
        &self,
        key: PreflightKey,
        eval: impl FnOnce() -> Result<(), CertError>,
    ) -> Result<(), CertError> {
        let followers = {
            let mut map = self
                .slots
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(slot) = map.get_mut(&key) {
                let (tx, rx) = mpsc::sync_channel(1);
                slot.next_waiters.push(tx);
                drop(map);
                match rx.recv() {
                    Ok(PreflightTurn::Done(res)) => return res,
                    Ok(PreflightTurn::Lead(followers)) => followers,
                    Err(_) => {
                        return Err(CertError::Other(StoreError::Unavailable {
                            retryable: true,
                        }));
                    }
                }
            } else {
                map.insert(key.clone(), PreflightSlot::default());
                Vec::new()
            }
        };

        let mut guard = PreflightLeadGuard {
            slots: &self.slots,
            key: &key,
            followers,
            finished: false,
        };
        let res = eval();
        for tx in guard.followers.drain(..) {
            let _ = tx.send(PreflightTurn::Done(res.clone()));
        }
        guard.finished = true;
        handoff_or_remove(&self.slots, &key);
        res
    }

    #[cfg(test)]
    fn waiter_count(&self, key: &PreflightKey) -> usize {
        self.slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .map_or(0, |s| s.next_waiters.len())
    }

    #[cfg(test)]
    fn slot_count(&self) -> usize {
        self.slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len()
    }
}

impl PgBackendHub {
    /// Run command preflight in strict contract order: declared-backend keyring separation FIRST
    /// (in declaration order), then `deployment.state` certification (`Full`), then touched space
    /// backends (`Space`), reusing successful server probes and coalescing concurrent callers
    /// through a 2-phase linearizable round barrier.
    pub(crate) fn check_command_preflight(
        &self,
        check_declared_separation: bool,
        check_state: bool,
        pg_spaces: &[String],
    ) -> Result<(), CertError> {
        let config = self.workspace.config();
        let run_sep = check_declared_separation
            && !config.backends.backends.is_empty()
            && matches!(
                config.backends.keyring,
                Some(KeyringConfig::Postgres { .. })
            );
        let state_backend = if check_state {
            config.backends.state.clone()
        } else {
            None
        };
        let mut space_backends: Vec<String> = Vec::new();
        for space in pg_spaces {
            if let Ok(id) = SpaceId::parse(space) {
                let backend_id = config.backends.backend_of(&id);
                if backend_id != crate::workspace::EMBEDDED_BACKEND
                    && !space_backends.iter().any(|b| b == backend_id)
                {
                    space_backends.push(backend_id.to_owned());
                }
            }
        }
        if !run_sep && state_backend.is_none() && space_backends.is_empty() {
            return Ok(());
        }
        let key = PreflightKey {
            check_declared_separation: run_sep,
            state_backend: state_backend.clone(),
            space_backends: space_backends.clone(),
        };
        self.preflight.run(key, || {
            let mut probed: BTreeMap<String, (PgPool, ServerInfo)> = BTreeMap::new();
            let mut separated = false;
            if run_sep {
                let (_, kr_pool, _) = self.keyring().map_err(|err| match err {
                    StoreError::Unavailable { .. } => CertError::KeyringUnavailable {
                        reason: err.to_string(),
                    },
                    other => CertError::Other(other),
                })?;
                if let Some(kr_pool) = kr_pool {
                    let mut kr_info: Option<ServerInfo> = None;
                    for backend in &config.backends.backends {
                        let pool = self.pool_for(&backend.id).map_err(CertError::Other)?;
                        let content_info =
                            probe_content_info_for_separation(&pool).map_err(CertError::Other)?;
                        let kr_ref = match &kr_info {
                            Some(info) => info,
                            None => {
                                let info =
                                    probe_keyring_info_for_separation(&kr_pool).map_err(|err| {
                                        if let Some(reason) =
                                            is_keyring_unavailable_store_error(&err)
                                        {
                                            CertError::KeyringUnavailable {
                                                reason: reason.to_owned(),
                                            }
                                        } else {
                                            CertError::Other(err)
                                        }
                                    })?;
                                kr_info.insert(info)
                            }
                        };
                        compare_separation(&content_info, kr_ref).map_err(CertError::Other)?;
                        probed.insert(backend.id.clone(), (pool, content_info));
                    }
                    separated = true;
                }
            }
            // Lazily load `attest` directly from the durable keyring at most ONCE for this
            // preflight round at the first certification that needs it, reusing that round-local
            // result across state + space backends even after an earlier transient open failure.
            let mut live_attest: LiveAttestSlot = None;
            if let Some(ref backend_id) = state_backend {
                let pre = probed.get(backend_id).cloned();
                self.verify_backend_inner(
                    backend_id,
                    CertificationScope::Full,
                    pre,
                    separated,
                    Some(&mut live_attest),
                )?;
            }
            for backend_id in &space_backends {
                if state_backend.as_deref() == Some(backend_id.as_str()) {
                    continue;
                }
                let pre = probed.get(backend_id).cloned();
                self.verify_backend_inner(
                    backend_id,
                    CertificationScope::Space,
                    pre,
                    separated,
                    Some(&mut live_attest),
                )?;
            }
            Ok(())
        })
    }
}

// ---------------------------------------------------------------------------
// Authenticated digest memo for `verify_backend_certification`
// ---------------------------------------------------------------------------

const MAX_CERT_MEMO_ENTRIES: usize = 16;

#[derive(Default)]
struct CertMemoInner {
    entries: HashMap<[u8; 32], VerifiedCertification>,
    order: VecDeque<[u8; 32]>,
}

/// Bounded digest-keyed memo of already-verified [`VerifiedCertification`] summaries.
///
/// Keyed by SHA-256 over EVERY column of [`StoredCertification`], the live [`ServerInfo`], the
/// required [`CertificationScope`], and the live keyring `attest` key bytes so ANY single-bit
/// change to any database column, report body, MAC, server identity, or keyring key misses and
/// runs full verification.
#[derive(Clone, Default)]
pub(crate) struct VerifiedCertMemo {
    inner: Arc<Mutex<CertMemoInner>>,
}

fn update_len_prefixed(h: &mut Sha256, bytes: &[u8]) {
    let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    h.update(len.to_be_bytes());
    h.update(bytes);
}

#[must_use]
pub(crate) fn certification_digest(
    row: &StoredCertification,
    server: &ServerInfo,
    required_scope: CertificationScope,
    attest_key: &[u8],
) -> [u8; 32] {
    let mut h = Sha256::new();
    update_len_prefixed(&mut h, b"umbel-cert-memo-v1");
    update_len_prefixed(&mut h, row.crate_name.as_bytes());
    update_len_prefixed(&mut h, row.crate_version.as_bytes());
    h.update(row.schema_version.to_be_bytes());
    update_len_prefixed(&mut h, row.server_product.as_bytes());
    h.update(row.server_major.to_be_bytes());
    h.update(row.suite_version.to_be_bytes());
    update_len_prefixed(&mut h, row.system_identifier.as_bytes());
    update_len_prefixed(&mut h, row.outcome.as_bytes());
    h.update(row.recorded_at.to_be_bytes());
    update_len_prefixed(&mut h, &row.mac);
    update_len_prefixed(&mut h, &row.report_json);
    update_len_prefixed(&mut h, server.product.as_bytes());
    h.update(server.major.to_be_bytes());
    update_len_prefixed(&mut h, server.system_identifier.as_bytes());
    let scope_tag: u8 = match required_scope {
        CertificationScope::Space => 1,
        CertificationScope::Full => 2,
    };
    h.update([scope_tag]);
    update_len_prefixed(&mut h, attest_key);
    h.finalize().into()
}

impl VerifiedCertMemo {
    pub(crate) fn get(&self, digest: &[u8; 32]) -> Option<VerifiedCertification> {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.entries.get(digest).cloned()
    }

    pub(crate) fn insert(&self, digest: [u8; 32], verified: VerifiedCertification) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.entries.contains_key(&digest) {
            return;
        }
        while guard.entries.len() >= MAX_CERT_MEMO_ENTRIES {
            let Some(oldest) = guard.order.pop_front() else {
                guard.entries.clear();
                break;
            };
            guard.entries.remove(&oldest);
        }
        guard.order.push_back(digest);
        guard.entries.insert(digest, verified);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_row() -> StoredCertification {
        StoredCertification {
            crate_name: "umbel-store-postgres".to_owned(),
            crate_version: "0.1.0".to_owned(),
            schema_version: 3,
            server_product: "PostgreSQL".to_owned(),
            server_major: 17,
            suite_version: 4,
            system_identifier: "sys-1".to_owned(),
            outcome: "passed".to_owned(),
            report_json: br#"{"outcome":"passed"}"#.to_vec(),
            mac: vec![0xab; 32],
            recorded_at: 1_750_000_000_000,
        }
    }

    fn sample_server() -> ServerInfo {
        ServerInfo {
            product: "PostgreSQL".to_owned(),
            version: "17.11".to_owned(),
            major: 17,
            system_identifier: "sys-1".to_owned(),
        }
    }

    #[test]
    fn cert_digest_changes_on_any_single_bit_tamper_or_scope_or_key_change() {
        let base = sample_row();
        let server = sample_server();
        let key = [0x11u8; 32];
        let d0 = certification_digest(&base, &server, CertificationScope::Full, &key);

        let mut flipped_mac = base.clone();
        flipped_mac.mac[0] ^= 1;
        assert_ne!(
            d0,
            certification_digest(&flipped_mac, &server, CertificationScope::Full, &key)
        );

        let mut flipped_json = base.clone();
        flipped_json.report_json[0] ^= 1;
        assert_ne!(
            d0,
            certification_digest(&flipped_json, &server, CertificationScope::Full, &key)
        );

        let mut flipped_outcome = base.clone();
        flipped_outcome.outcome = "failed".to_owned();
        assert_ne!(
            d0,
            certification_digest(&flipped_outcome, &server, CertificationScope::Full, &key)
        );

        assert_ne!(
            d0,
            certification_digest(&base, &server, CertificationScope::Space, &key)
        );

        let mut flipped_key = key;
        flipped_key[31] ^= 1;
        assert_ne!(
            d0,
            certification_digest(&base, &server, CertificationScope::Full, &flipped_key)
        );
    }

    #[test]
    fn cert_memo_evicts_oldest_beyond_cap() {
        let memo = VerifiedCertMemo::default();
        let v = VerifiedCertification {
            scope: CertificationScope::Full,
            at: "2026-12-04T00:00:00Z".to_owned(),
            suite_version: 4,
            groups: 38,
            cases: 250,
        };
        for i in 0..(MAX_CERT_MEMO_ENTRIES + 4) {
            let mut k = [0u8; 32];
            k[0] = u8::try_from(i).unwrap();
            memo.insert(k, v.clone());
        }
        assert!(memo.get(&[0u8; 32]).is_none());
        let mut last = [0u8; 32];
        last[0] = u8::try_from(MAX_CERT_MEMO_ENTRIES + 3).unwrap();
        assert!(memo.get(&last).is_some());
    }

    fn sample_key() -> PreflightKey {
        PreflightKey {
            check_declared_separation: true,
            state_backend: Some("primary".to_owned()),
            space_backends: vec!["primary".to_owned()],
        }
    }

    #[test]
    fn preflight_coalescer_round_boundary_serves_fresh_result_to_late_arrivals() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        let coalescer = PreflightCoalescer::default();
        let key = sample_key();
        let fail_now = Arc::new(AtomicBool::new(false));
        let probes = Arc::new(AtomicUsize::new(0));
        let (observed_tx, observed_rx) = mpsc::sync_channel::<()>(1);
        let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);

        let c1 = coalescer.clone();
        let k1 = key.clone();
        let f1 = Arc::clone(&fail_now);
        let p1 = Arc::clone(&probes);
        let t1 = std::thread::spawn(move || {
            c1.run(k1, || {
                p1.fetch_add(1, Ordering::SeqCst);
                let res = if f1.load(Ordering::SeqCst) {
                    Err(CertError::Tampered {
                        backend: "primary".to_owned(),
                        reason: "tampered".to_owned(),
                    })
                } else {
                    Ok(())
                };
                observed_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                res
            })
        });

        observed_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("round 1 must observe state");

        // Flip probe outcome AFTER round 1 observed Ok(()), then enqueue caller 2.
        fail_now.store(true, Ordering::SeqCst);
        let c2 = coalescer.clone();
        let k2 = key.clone();
        let f2 = Arc::clone(&fail_now);
        let p2 = Arc::clone(&probes);
        let (done2_tx, done2_rx) = mpsc::sync_channel(1);
        let t2 = std::thread::spawn(move || {
            let res = c2.run(k2, || {
                p2.fetch_add(1, Ordering::SeqCst);
                if f2.load(Ordering::SeqCst) {
                    Err(CertError::Tampered {
                        backend: "primary".to_owned(),
                        reason: "tampered".to_owned(),
                    })
                } else {
                    Ok(())
                }
            });
            let _ = done2_tx.send(res);
        });

        let wait_deadline = Instant::now() + Duration::from_secs(5);
        while coalescer.waiter_count(&key) < 1 {
            assert!(
                Instant::now() < wait_deadline,
                "caller 2 did not enqueue behind active round 1"
            );
            std::thread::yield_now();
        }
        release_tx.send(()).unwrap();

        let res1 = t1.join().expect("t1 thread");
        let res2 = done2_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("caller 2 must complete promptly");
        t2.join().expect("t2 thread");

        assert!(res1.is_ok(), "round 1 observed clean state");
        assert!(
            matches!(res2, Err(CertError::Tampered { .. })),
            "caller 2 arriving after round 1 observation must get fresh tampered result, got {res2:?}"
        );
        assert_eq!(probes.load(Ordering::SeqCst), 2);
        assert_eq!(
            coalescer.slot_count(),
            0,
            "idle preflight slot must be reclaimed"
        );
    }

    #[test]
    fn preflight_coalescer_leader_unwind_wakes_followers_and_reclaims_slot() {
        use std::time::{Duration, Instant};

        let coalescer = PreflightCoalescer::default();
        let key = sample_key();
        let (r1_entered_tx, r1_entered_rx) = mpsc::sync_channel::<()>(1);
        let (r1_release_tx, r1_release_rx) = mpsc::sync_channel::<()>(1);

        let c1 = coalescer.clone();
        let k1 = key.clone();
        let t1 = std::thread::spawn(move || {
            c1.run(k1, || {
                r1_entered_tx.send(()).unwrap();
                r1_release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(())
            })
        });
        r1_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("round 1 entered");

        // Enqueue two waiters for round 2: the promoted round-2 leader panics, and its follower
        // MUST receive a retryable Unavailable error rather than hanging, with the slot reclaimed.
        let c2 = coalescer.clone();
        let k2 = key.clone();
        let (done2_tx, done2_rx) = mpsc::sync_channel(1);
        let t2 = std::thread::spawn(move || {
            let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = c2.run(k2, || -> Result<(), CertError> {
                    panic!("simulated round-2 leader unwind");
                });
            }))
            .is_err();
            let _ = done2_tx.send(panicked);
        });

        let wait_deadline = Instant::now() + Duration::from_secs(5);
        while coalescer.waiter_count(&key) < 1 {
            assert!(Instant::now() < wait_deadline, "waiter 2 did not enqueue");
            std::thread::yield_now();
        }

        let c3 = coalescer.clone();
        let k3 = key.clone();
        let (done3_tx, done3_rx) = mpsc::sync_channel(1);
        let t3 = std::thread::spawn(move || {
            let res = c3.run(k3, || Ok(()));
            let _ = done3_tx.send(res);
        });

        while coalescer.waiter_count(&key) < 2 {
            assert!(Instant::now() < wait_deadline, "waiter 3 did not enqueue");
            std::thread::yield_now();
        }

        r1_release_tx.send(()).unwrap();

        assert!(t1.join().expect("t1").is_ok());
        assert!(
            done2_rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            "round-2 leader must panic inside eval"
        );
        let res3 = done3_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("follower 3 must wake when leader unwinds");
        assert!(
            matches!(
                res3,
                Err(CertError::Other(StoreError::Unavailable {
                    retryable: true
                }))
            ),
            "follower must receive retryable Unavailable on leader unwind, got {res3:?}"
        );
        t2.join().expect("t2");
        t3.join().expect("t3");
        assert_eq!(
            coalescer.slot_count(),
            0,
            "slot must be reclaimed after leader unwind"
        );
    }
}
