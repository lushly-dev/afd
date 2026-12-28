//! Per-process PostgreSQL cluster concurrency gate and temporary directory placement (`/dev/shm`
//! on Linux when available and roomy, `UMBEL_PG_TMPDIR` override, or system temp dir fallback).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use tempfile::TempDir;

use crate::Error;

const ENV_PG_TMPDIR: &str = "UMBEL_PG_TMPDIR";
const ENV_PG_MAX_CLUSTERS: &str = "UMBEL_PG_MAX_CLUSTERS";

/// Default limit on concurrent throwaway PostgreSQL clusters in one test process.
pub const DEFAULT_MAX_CLUSTERS: usize = 8;

#[cfg(any(target_os = "linux", test))]
pub(crate) const MIN_SHM_FREE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
#[cfg(target_os = "linux")]
pub(crate) const LINUX_SHM_DIR: &str = "/dev/shm";

struct GateState {
    active: usize,
    next_ticket: u64,
    waiters: VecDeque<u64>,
}

pub(crate) struct ClusterGate {
    limit: usize,
    state: Mutex<GateState>,
    condvar: Condvar,
}

pub(crate) struct SlotPermit {
    gate: Arc<ClusterGate>,
}

impl Drop for SlotPermit {
    fn drop(&mut self) {
        let mut state = match self.gate.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.active = state.active.saturating_sub(1);
        self.gate.condvar.notify_all();
    }
}

impl ClusterGate {
    pub(crate) fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            limit: limit.max(1),
            state: Mutex::new(GateState {
                active: 0,
                next_ticket: 0,
                waiters: VecDeque::new(),
            }),
            condvar: Condvar::new(),
        })
    }

    fn fits(&self, active: usize, count: usize) -> bool {
        if count <= self.limit {
            active.saturating_add(count) <= self.limit
        } else {
            active == 0
        }
    }

    pub(crate) fn acquire(gate: &Arc<Self>, count: usize) -> Vec<SlotPermit> {
        if count == 0 {
            return Vec::new();
        }
        let mut state = match gate.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if !state.waiters.is_empty() || !gate.fits(state.active, count) {
            let ticket = state.next_ticket;
            state.next_ticket = state.next_ticket.wrapping_add(1);
            state.waiters.push_back(ticket);
            while state.waiters.front() != Some(&ticket) || !gate.fits(state.active, count) {
                state = match gate.condvar.wait(state) {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
            }
            let _ = state.waiters.pop_front();
        }
        state.active = state.active.saturating_add(count);
        gate.condvar.notify_all();
        drop(state);
        (0..count)
            .map(|_| SlotPermit {
                gate: Arc::clone(gate),
            })
            .collect()
    }

    pub(crate) fn acquire_exempt(gate: &Arc<Self>, count: usize) -> Vec<SlotPermit> {
        if count == 0 {
            return Vec::new();
        }
        let mut state = match gate.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.active = state.active.saturating_add(count);
        drop(state);
        (0..count)
            .map(|_| SlotPermit {
                gate: Arc::clone(gate),
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn waiter_count(&self) -> usize {
        match self.state.lock() {
            Ok(guard) => guard.waiters.len(),
            Err(poisoned) => poisoned.into_inner().waiters.len(),
        }
    }
}

static GLOBAL_CLUSTER_GATE: OnceLock<Result<Arc<ClusterGate>, String>> = OnceLock::new();

fn parse_max_clusters(raw: Option<&str>) -> Result<usize, String> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(DEFAULT_MAX_CLUSTERS);
    };
    let parsed: usize = raw
        .parse()
        .map_err(|_| format!("{ENV_PG_MAX_CLUSTERS} must be a positive integer, got `{raw}`"))?;
    if parsed == 0 {
        return Err(format!("{ENV_PG_MAX_CLUSTERS} must be at least 1, got 0"));
    }
    Ok(parsed)
}

pub(crate) fn global_cluster_gate() -> Result<&'static Arc<ClusterGate>, Error> {
    let result = GLOBAL_CLUSTER_GATE.get_or_init(|| {
        let env_val = match std::env::var(ENV_PG_MAX_CLUSTERS) {
            Ok(v) => Some(v),
            Err(std::env::VarError::NotPresent) => None,
            Err(std::env::VarError::NotUnicode(_)) => {
                return Err(format!("{ENV_PG_MAX_CLUSTERS} must be valid UTF-8"));
            }
        };
        parse_max_clusters(env_val.as_deref()).map(ClusterGate::new)
    });
    result.as_ref().map_err(|msg| Error::new(msg.clone()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TempDirPlan {
    Explicit(PathBuf),
    Prefer {
        preferred: PathBuf,
        fallback: PathBuf,
    },
    Default(PathBuf),
}

pub(crate) fn plan_temp_dir(
    env_tmpdir: Option<PathBuf>,
    durable: bool,
    shm_dir: Option<&Path>,
    shm_writable: bool,
    shm_available_bytes: Option<u64>,
    min_shm_free_bytes: u64,
    default_tmpdir: PathBuf,
) -> TempDirPlan {
    if let Some(explicit) = env_tmpdir
        && !explicit.as_os_str().is_empty()
    {
        return TempDirPlan::Explicit(explicit);
    }
    if !durable
        && let Some(shm) = shm_dir
        && shm_writable
        && shm_available_bytes.is_some_and(|avail| avail >= min_shm_free_bytes)
    {
        return TempDirPlan::Prefer {
            preferred: shm.to_path_buf(),
            fallback: default_tmpdir,
        };
    }
    TempDirPlan::Default(default_tmpdir)
}

#[cfg(target_os = "linux")]
pub(crate) fn probe_shm(path: &Path) -> (bool, Option<u64>) {
    if !path.is_dir() {
        return (false, None);
    }
    let writable = rustix::fs::access(
        path,
        rustix::fs::Access::WRITE_OK | rustix::fs::Access::EXEC_OK,
    )
    .is_ok();
    let avail = rustix::fs::statvfs(path).ok().map(|st| {
        let block_size = if st.f_frsize > 0 {
            st.f_frsize
        } else {
            st.f_bsize
        };
        st.f_bavail.saturating_mul(block_size)
    });
    (writable, avail)
}

pub(crate) fn materialize_temp_dir(plan: TempDirPlan) -> Result<TempDir, Error> {
    // Keep the temp dir name short so `<dir>/s/.s.PGSQL.<port>` stays well under macOS's
    // 104-byte Unix domain socket path limit.
    let make_in = |parent: &Path| tempfile::Builder::new().prefix("upg-").tempdir_in(parent);
    match plan {
        TempDirPlan::Explicit(dir) => make_in(&dir).map_err(|error| {
            Error::new(format!(
                "cannot create temp dir in {} ({ENV_PG_TMPDIR}): {error}",
                dir.display()
            ))
        }),
        TempDirPlan::Prefer {
            preferred,
            fallback,
        } => match make_in(&preferred) {
            Ok(dir) => Ok(dir),
            Err(_) => make_in(&fallback).map_err(|error| {
                Error::new(format!(
                    "cannot create temp dir in {}: {error}",
                    fallback.display()
                ))
            }),
        },
        TempDirPlan::Default(dir) => make_in(&dir).map_err(|error| {
            Error::new(format!(
                "cannot create temp dir in {}: {error}",
                dir.display()
            ))
        }),
    }
}

pub(crate) fn create_cluster_dir(durable: bool) -> Result<TempDir, Error> {
    let env_tmpdir = std::env::var_os(ENV_PG_TMPDIR)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let default_tmpdir = std::env::temp_dir();
    #[cfg(target_os = "linux")]
    let plan = {
        let shm = Path::new(LINUX_SHM_DIR);
        let (writable, avail) = if env_tmpdir.is_none() && !durable {
            probe_shm(shm)
        } else {
            (false, None)
        };
        plan_temp_dir(
            env_tmpdir,
            durable,
            Some(shm),
            writable,
            avail,
            MIN_SHM_FREE_BYTES,
            default_tmpdir,
        )
    };
    #[cfg(not(target_os = "linux"))]
    let plan = plan_temp_dir(env_tmpdir, durable, None, false, None, 0, default_tmpdir);
    materialize_temp_dir(plan)
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use super::*;

    #[test]
    fn temp_dir_plan_prefers_shm_on_linux_falls_back_when_missing_or_full_and_honors_override() {
        let shm = Path::new("/dev/shm");
        let normal = PathBuf::from("/tmp");
        let custom = PathBuf::from("/custom/pg");

        // /dev/shm available, writable, >= 4 GiB free -> prefers /dev/shm.
        assert_eq!(
            plan_temp_dir(
                None,
                false,
                Some(shm),
                true,
                Some(MIN_SHM_FREE_BYTES),
                MIN_SHM_FREE_BYTES,
                normal.clone(),
            ),
            TempDirPlan::Prefer {
                preferred: shm.to_path_buf(),
                fallback: normal.clone(),
            }
        );

        // /dev/shm too full (< 4 GiB free) -> falls back to normal temp dir.
        assert_eq!(
            plan_temp_dir(
                None,
                false,
                Some(shm),
                true,
                Some(MIN_SHM_FREE_BYTES - 1),
                MIN_SHM_FREE_BYTES,
                normal.clone(),
            ),
            TempDirPlan::Default(normal.clone())
        );

        // /dev/shm missing or unwritable -> falls back to normal temp dir.
        assert_eq!(
            plan_temp_dir(
                None,
                false,
                Some(shm),
                false,
                Some(MIN_SHM_FREE_BYTES * 2),
                MIN_SHM_FREE_BYTES,
                normal.clone(),
            ),
            TempDirPlan::Default(normal.clone())
        );
        assert_eq!(
            plan_temp_dir(
                None,
                false,
                Some(shm),
                true,
                None,
                MIN_SHM_FREE_BYTES,
                normal.clone(),
            ),
            TempDirPlan::Default(normal.clone())
        );

        // Non-Linux (shm_dir = None) -> normal temp dir.
        assert_eq!(
            plan_temp_dir(
                None,
                false,
                None,
                true,
                Some(MIN_SHM_FREE_BYTES * 2),
                MIN_SHM_FREE_BYTES,
                normal.clone(),
            ),
            TempDirPlan::Default(normal.clone())
        );

        // Durable cluster without UMBEL_PG_TMPDIR -> normal temp dir (real disk).
        assert_eq!(
            plan_temp_dir(
                None,
                true,
                Some(shm),
                true,
                Some(MIN_SHM_FREE_BYTES * 2),
                MIN_SHM_FREE_BYTES,
                normal.clone(),
            ),
            TempDirPlan::Default(normal.clone())
        );

        // UMBEL_PG_TMPDIR wins over both /dev/shm and normal temp dir (including durable).
        for durable in [false, true] {
            assert_eq!(
                plan_temp_dir(
                    Some(custom.clone()),
                    durable,
                    Some(shm),
                    true,
                    Some(MIN_SHM_FREE_BYTES * 2),
                    MIN_SHM_FREE_BYTES,
                    normal.clone(),
                ),
                TempDirPlan::Explicit(custom.clone())
            );
        }
    }

    #[test]
    fn materialize_temp_dir_falls_back_when_preferred_dir_is_missing() {
        let fallback = tempfile::tempdir().expect("fallback");
        let missing = fallback.path().join("no-such-shm");
        let created = materialize_temp_dir(TempDirPlan::Prefer {
            preferred: missing,
            fallback: fallback.path().to_path_buf(),
        })
        .expect("fallback tempdir");
        assert!(created.path().starts_with(fallback.path()));
    }

    #[test]
    fn parse_max_clusters_defaults_and_rejects_invalid_values() {
        assert_eq!(parse_max_clusters(None), Ok(DEFAULT_MAX_CLUSTERS));
        assert_eq!(parse_max_clusters(Some("")), Ok(DEFAULT_MAX_CLUSTERS));
        assert_eq!(parse_max_clusters(Some("2")), Ok(2));
        assert!(parse_max_clusters(Some("0")).is_err());
        assert!(parse_max_clusters(Some("abc")).is_err());
    }

    #[test]
    fn cluster_gate_blocks_third_acquire_until_one_drops_and_prevents_batch_starvation() {
        let gate = ClusterGate::new(2);
        let p1 = ClusterGate::acquire(&gate, 1);
        let p2 = ClusterGate::acquire(&gate, 1);

        let (entered_tx, entered_rx) = mpsc::channel();
        let (acquired_tx, acquired_rx) = mpsc::channel();
        let gate_third = Arc::clone(&gate);
        let third = thread::spawn(move || {
            let _ = entered_tx.send(());
            let permit = ClusterGate::acquire(&gate_third, 1);
            let _ = acquired_tx.send(());
            drop(permit);
        });

        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("third thread started");
        assert!(
            acquired_rx
                .recv_timeout(Duration::from_millis(120))
                .is_err(),
            "third acquire must wait while two permits are held"
        );

        drop(p1);
        acquired_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("third acquire must proceed once one permit drops");
        third.join().expect("join third thread");
        drop(p2);

        // Batch acquire (2) queued behind an active single permit must not starve behind a later
        // single acquire.
        let held = ClusterGate::acquire(&gate, 1);
        let (batch_ready_tx, batch_ready_rx) = mpsc::channel();
        let (order_tx, order_rx) = mpsc::channel();
        let gate_batch = Arc::clone(&gate);
        let order_batch = order_tx.clone();
        let batch_thread = thread::spawn(move || {
            let _ = batch_ready_tx.send(());
            let permits = ClusterGate::acquire(&gate_batch, 2);
            let _ = order_batch.send("batch");
            drop(permits);
        });
        batch_ready_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("batch waiter started");
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if gate.waiter_count() == 1 {
                break;
            }
            assert!(Instant::now() < deadline, "batch waiter never queued");
            thread::sleep(Duration::from_millis(5));
        }

        let gate_single = Arc::clone(&gate);
        let single_thread = thread::spawn(move || {
            let permit = ClusterGate::acquire(&gate_single, 1);
            let _ = order_tx.send("single");
            drop(permit);
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if gate.waiter_count() == 2 {
                break;
            }
            assert!(Instant::now() < deadline, "single waiter never queued");
            thread::sleep(Duration::from_millis(5));
        }

        drop(held);
        let first = order_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first order");
        let second = order_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("second order");
        assert_eq!((first, second), ("batch", "single"));
        batch_thread.join().expect("join batch");
        single_thread.join().expect("join single");
    }

    #[test]
    fn cluster_gate_exempt_acquire_never_blocks_and_counts_toward_active() {
        let gate = ClusterGate::new(1);
        let p1 = ClusterGate::acquire(&gate, 1);
        let exempt = ClusterGate::acquire_exempt(&gate, 1);
        assert_eq!(gate.state.lock().expect("lock").active, 2);
        drop(exempt);
        assert_eq!(gate.state.lock().expect("lock").active, 1);
        drop(p1);
        assert_eq!(gate.state.lock().expect("lock").active, 0);
    }
}
