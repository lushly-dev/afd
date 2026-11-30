//! Suite version 4 against deliberately broken backends (phase 6 specification, section 3.3):
//! here, what needs no real backend. A store that never checks the blocking guard is caught by
//! `instances` calling it from an async task (section 3.1); and `rotation`'s epoch branch, which
//! the embedded backend (it has no epochs) never reaches, runs against an in-memory key admin
//! with epochs over the fake document store, passing when it is correct and failing each fault.
//! The groups that need a real backend are caught on the embedded one, broken one way at a time
//! (`store-embedded/tests/it/suite_v4_detects/`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use crate::support::{Fault, factory};
use umbel_store::admin::{
    CheckReport, FreezeMark, KeyAdmin, KeyEpochStatus, MemoryChangeTrace, RetiredMark,
    RotateStepResult, SpaceShow, SpaceSnapshot, StoreAdmin,
};
use umbel_store::archive::{ArchiveItem, SpaceDigests};
use umbel_store::conformance::{
    BeginEpoch, Hooks, Outcome, Report, SealedRow, SealedUnder, Stores, Suite, run_groups,
    run_suite,
};
use umbel_store::{
    BackendDescriptor, BackendKind, DocumentStore, ListQuery, ReaderFilter, Rev, StoreError,
};

fn case(report: &Report, group: &str, case: &str) -> Option<Outcome> {
    report
        .group(group)?
        .cases
        .iter()
        .find(|c| c.name == case)
        .map(|c| c.outcome.clone())
}

#[test]
fn a_store_that_ignores_the_blocking_guard_is_caught() {
    let async_case = "a_call_from_an_async_task_is_refused";
    let sound = run_groups(&factory(Fault::None), None, &["instances"]);
    assert_eq!(
        case(&sound, "instances", async_case),
        Some(Outcome::Passed),
        "{sound}"
    );
    let broken = run_groups(&factory(Fault::IgnoresBlockingGuard), None, &["instances"]);
    assert!(
        matches!(
            case(&broken, "instances", async_case),
            Some(Outcome::Failed(_))
        ),
        "{broken}"
    );
}

/// What is broken in the epoch fake.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EpochFault {
    None,
    /// An epoch rows still reference is destroyed.
    DestroysInUse,
    /// A write during a rotation seals under the old epoch.
    WritesInOldEpoch,
    /// The same, and each write also re-seals an old row in place, so the counts could cancel.
    WritesInOldEpochResealing,
    /// A rotation's progress is the handle's, lost when it is dropped.
    ForgetsProgress,
    /// A destruction is answered and not recorded.
    KeepsDestroyed,
}

/// One store's keyring: the current epoch, each document's, and what was destroyed.
struct Keyring {
    fault: EpochFault,
    current: u64,
    rows: BTreeMap<String, u64>,
    destroyed: BTreeSet<u64>,
}

impl Keyring {
    /// Seal a row not seen before, as a write does: under the current epoch (or, broken, the
    /// one before it while a rotation is in progress).
    fn seal(&mut self, id: String) {
        if self.rows.contains_key(&id) {
            return;
        }
        let current = self.current;
        let misplaces = matches!(
            self.fault,
            EpochFault::WritesInOldEpoch | EpochFault::WritesInOldEpochResealing
        ) && self.rows.values().any(|e| *e < current);
        let sealed = if misplaces { current - 1 } else { current };
        self.rows.insert(id, sealed);
        if misplaces && self.fault == EpochFault::WritesInOldEpochResealing {
            let old = self
                .rows
                .iter()
                .find(|(_, e)| **e < current)
                .map(|(id, _)| id.clone());
            if let Some(old) = old {
                self.rows.insert(old, current);
            }
        }
    }
}

type Registry = Mutex<BTreeMap<PathBuf, Arc<Mutex<Keyring>>>>;

fn registry() -> &'static Registry {
    static KEYRINGS: OnceLock<Registry> = OnceLock::new();
    KEYRINGS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn keyring(dir: &Path) -> Option<Arc<Mutex<Keyring>>> {
    registry()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(dir)
        .cloned()
}

fn sealed_under(dir: &Path, _space: &str, row: SealedRow<'_>) -> Result<u64, StoreError> {
    let SealedRow::Document(document) = row else {
        return Err(StoreError::invalid("the fake keeps no memory"));
    };
    let ring = keyring(dir).ok_or(StoreError::NotFound)?;
    let mut ring = ring
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    ring.seal(document.to_owned());
    Ok(ring.rows[document])
}

fn begin_epoch(dir: &Path, _space: &str) -> Result<(), StoreError> {
    let ring = keyring(dir).ok_or(StoreError::NotFound)?;
    let mut ring = ring
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    ring.current += 1;
    Ok(())
}

/// The fake's admin: keys only.
struct EpochAdmin {
    ring: Arc<Mutex<Keyring>>,
    documents: Arc<dyn DocumentStore>,
}

struct EpochKeys {
    ring: Arc<Mutex<Keyring>>,
    documents: Arc<dyn DocumentStore>,
    /// The handle's own progress, for [`EpochFault::ForgetsProgress`].
    rotated: Mutex<BTreeMap<String, u64>>,
}

impl EpochKeys {
    /// Every document's epoch: what the keyring recorded, a new one sealed now.
    fn sync(&self, ring: &mut Keyring) -> Result<BTreeMap<String, u64>, StoreError> {
        let docs = self
            .documents
            .list_documents(&ListQuery::all(500), &ReaderFilter::derivation())?;
        for meta in docs.items {
            ring.seal(meta.id);
        }
        let mut rows = ring.rows.clone();
        if ring.fault == EpochFault::ForgetsProgress {
            let rotated = self
                .rotated
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            rows.extend(rotated.iter().map(|(k, v)| (k.clone(), *v)));
        }
        Ok(rows)
    }

    fn ring(&self) -> std::sync::MutexGuard<'_, Keyring> {
        self.ring
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl KeyAdmin for EpochKeys {
    fn status(&self) -> Result<KeyEpochStatus, StoreError> {
        let mut ring = self.ring();
        let rows = self.sync(&mut ring)?;
        let mut live: BTreeSet<u64> = rows.values().copied().collect();
        live.insert(ring.current);
        let oldest_kept = (1..=ring.current)
            .find(|e| !ring.destroyed.contains(e))
            .unwrap_or(ring.current);
        Ok(KeyEpochStatus {
            current: ring.current,
            live: live.into_iter().collect(),
            oldest_kept,
            rotation_overdue: false,
            rotation_in_progress: rows.values().any(|e| *e < ring.current),
        })
    }

    fn rotate_step(&self, batch_limit: u32) -> Result<RotateStepResult, StoreError> {
        let mut ring = self.ring();
        let rows = self.sync(&mut ring)?;
        let current = ring.current;
        let old: Vec<String> = rows
            .iter()
            .filter(|(_, e)| **e < current)
            .map(|(id, _)| id.clone())
            .collect();
        let take = old.len().min(batch_limit as usize);
        for id in &old[..take] {
            if ring.fault == EpochFault::ForgetsProgress {
                self.rotated
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(id.clone(), current);
            } else {
                ring.rows.insert(id.clone(), current);
            }
        }
        let remaining = (old.len() - take) as u64;
        Ok(RotateStepResult {
            rotated_rows: take as u64,
            remaining_rows: remaining,
            completed: remaining == 0,
        })
    }

    fn destroy_epoch(&self, epoch: u64) -> Result<(), StoreError> {
        let mut ring = self.ring();
        let rows = self.sync(&mut ring)?;
        if epoch == 0 || epoch >= ring.current || ring.destroyed.contains(&epoch) {
            return Err(StoreError::EpochMissing { epoch });
        }
        let referencing = rows.values().filter(|e| **e == epoch).count() as u64;
        if referencing > 0 && ring.fault != EpochFault::DestroysInUse {
            return Err(StoreError::EpochInUse {
                epoch,
                rows: referencing,
            });
        }
        if ring.fault != EpochFault::KeepsDestroyed {
            ring.destroyed.insert(epoch);
        }
        Ok(())
    }
}

fn unsupported<T>() -> Result<T, StoreError> {
    Err(StoreError::Unsupported(
        "the epoch fake keeps keys only".to_owned(),
    ))
}

impl StoreAdmin for EpochAdmin {
    fn show(&self, _reader: &ReaderFilter, _totals: bool) -> Result<SpaceShow, StoreError> {
        unsupported()
    }
    fn check(&self) -> Result<CheckReport, StoreError> {
        unsupported()
    }
    fn digest(&self) -> Result<SpaceDigests, StoreError> {
        unsupported()
    }
    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>, StoreError> {
        unsupported()
    }
    fn freeze(&self, _mark: FreezeMark) -> Result<(), StoreError> {
        unsupported()
    }
    fn thaw(&self) -> Result<(), StoreError> {
        unsupported()
    }
    fn export(
        &self,
        _sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        unsupported()
    }
    fn import(
        &self,
        _items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    ) -> Result<(), StoreError> {
        unsupported()
    }
    fn retire(&self, _mark: RetiredMark) -> Result<(), StoreError> {
        unsupported()
    }
    fn retire_resume(&self) -> Result<bool, StoreError> {
        unsupported()
    }
    fn keys(&self) -> Result<Box<dyn KeyAdmin>, StoreError> {
        Ok(Box::new(EpochKeys {
            ring: self.ring.clone(),
            documents: self.documents.clone(),
            rotated: Mutex::new(BTreeMap::new()),
        }))
    }
    fn memory_change_traces(
        &self,
        _after: Rev,
        _limit: u32,
    ) -> Result<Vec<MemoryChangeTrace>, StoreError> {
        unsupported()
    }
}

/// The fake document store with the epoch admin: one keyring per directory, at epoch 1.
fn epoch_factory(fault: EpochFault) -> impl Fn(&Path, &str) -> Result<Stores, StoreError> {
    let documents = factory(Fault::None);
    move |dir, space| {
        let mut stores = documents(dir, space)?;
        let ring = registry()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(dir.to_owned())
            .or_insert_with(|| {
                Arc::new(Mutex::new(Keyring {
                    fault,
                    current: 1,
                    rows: BTreeMap::new(),
                    destroyed: BTreeSet::new(),
                }))
            })
            .clone();
        stores.admin = Some(Arc::new(EpochAdmin {
            ring,
            documents: stores.documents.clone(),
        }));
        let begin: BeginEpoch = begin_epoch;
        let sealed: SealedUnder = sealed_under;
        stores.hooks = Hooks {
            begin_epoch: Some(begin),
            sealed_under: Some(sealed),
            ..Hooks::default()
        };
        Ok(stores)
    }
}

#[test]
fn a_correct_epoch_backend_passes_the_rotation_group() {
    let report = run_groups(&epoch_factory(EpochFault::None), None, &["rotation"]);
    report.assert_passed();
    let rotation = report.group("rotation").expect("the group ran");
    assert_eq!(rotation.cases.len(), 5);
    assert!(report.skipped().is_empty(), "{report}");
}

#[test]
fn each_epoch_fault_fails_where_it_should() {
    for (fault, failing, because) in [
        (
            EpochFault::DestroysInUse,
            "an_epoch_a_row_references_cannot_be_destroyed",
            "destroying an epoch rows reference",
        ),
        (
            EpochFault::WritesInOldEpoch,
            "writes_during_a_rotation_land_in_the_new_epoch",
            "added rows to rotate",
        ),
        (
            EpochFault::WritesInOldEpochResealing,
            "writes_during_a_rotation_land_in_the_new_epoch",
            "added rows to rotate",
        ),
        (
            EpochFault::ForgetsProgress,
            "a_rotation_stopped_part_way_is_finished_by_the_next",
            "kept, not done again",
        ),
        (
            EpochFault::KeepsDestroyed,
            "after_destruction_nothing_references_the_epoch",
            "nor kept",
        ),
    ] {
        let report = run_groups(&epoch_factory(fault), None, &["rotation"]);
        assert!(
            matches!(
                case(&report, "rotation", failing),
                Some(Outcome::Failed(why)) if why.contains(because)
            ),
            "{fault:?} was not caught by rotation::{failing} (`{because}`):\n{report}"
        );
    }
}

#[test]
fn an_epoch_backend_without_its_hook_fails_rather_than_skips() {
    let without = |dir: &Path, space: &str| -> Result<Stores, StoreError> {
        let mut stores = epoch_factory(EpochFault::None)(dir, space)?;
        stores.hooks = Hooks::default();
        Ok(stores)
    };
    let report = run_groups(&without, None, &["rotation"]);
    assert_eq!(report.failures().len(), 5, "{report}");
}

#[test]
fn a_run_without_every_group_whole_does_not_certify() {
    let report = run_suite(&Suite {
        factory: &factory(Fault::None),
        spawn_writer: None,
        state: None,
    });
    report.assert_passed();
    let backend = BackendDescriptor {
        kind: BackendKind::Embedded,
        crate_name: "umbel-store-fake".to_owned(),
        crate_version: "0.1.0".to_owned(),
        schema_version: 1,
        server: None,
        has_epochs: false,
    };
    let certification = report.certification(&backend, 1_795_946_400_000);
    assert_eq!(certification.outcome, "failed");
    assert!(certification.failures.is_empty(), "nothing failed");
    assert_eq!(certification.skipped.len(), report.skipped().len());
    assert_eq!(certification.suite.cases as usize, report.cases());
    assert!(
        std::panic::catch_unwind(|| report.assert_certified(&backend, 0)).is_err(),
        "a run with skips is not certified"
    );
}
