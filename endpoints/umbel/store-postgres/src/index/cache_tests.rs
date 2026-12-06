//! Unit tests for [`super::cache::LocalIndexCache`]: publication mtime refresh, and the sweep
//! lock's release.

use std::io::Write;
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime};

use crate::index::cache::LocalIndexCache;
#[cfg(unix)]
use crate::index::cache::SWEEP_LOCK_FILE;
#[cfg(unix)]
use crate::index::sweep_lock::HeldSweepLock;
use crate::schema::SchemaName;

#[test]
fn publish_staging_refreshes_mtime_without_touching_existing_target() {
    let root = tempfile::tempdir().unwrap();
    let schema = SchemaName::for_space(&[0x22u8; 32], "mtime-refresh");
    let gate = Arc::new(RwLock::new(false));
    let cache = LocalIndexCache::open(root.path(), "main", &schema, gate).unwrap();

    let old_time = SystemTime::now() - Duration::from_secs(60);
    let mut staging = cache.create_staging_file().unwrap();
    staging.file_mut().write_all(b"fresh-on-publish").unwrap();
    staging.file_mut().sync_all().unwrap();
    staging.file_mut().set_modified(old_time).unwrap();
    cache
        .publish_staging_file(staging, "seg-mtime.store")
        .unwrap();

    let target_path = cache.space_dir().join("seg-mtime.store");
    let published_mtime = std::fs::metadata(&target_path).unwrap().modified().unwrap();
    let age = SystemTime::now()
        .duration_since(published_mtime)
        .unwrap_or(Duration::ZERO);
    assert!(
        age < Duration::from_secs(5),
        "published file mtime should be refreshed at publish time, got age {age:?}"
    );

    // Backdate the existing published file, then race a second publish (`EEXIST`): the
    // pre-existing file's mtime must remain untouched so stale-file pruning still ages it.
    std::fs::OpenOptions::new()
        .write(true)
        .open(&target_path)
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    let mut dup = cache.create_staging_file().unwrap();
    dup.file_mut().write_all(b"fresh-on-publish").unwrap();
    dup.file_mut().sync_all().unwrap();
    cache.publish_staging_file(dup, "seg-mtime.store").unwrap();

    let after_dup_mtime = std::fs::metadata(&target_path).unwrap().modified().unwrap();
    let after_dup_age = SystemTime::now()
        .duration_since(after_dup_mtime)
        .unwrap_or(Duration::ZERO);
    assert!(
        after_dup_age >= Duration::from_secs(30),
        "EEXIST publish must not refresh pre-existing target mtime, got age {after_dup_age:?}"
    );
}

#[cfg(unix)]
#[test]
fn a_sweep_lock_released_while_another_descriptor_shares_it_lets_the_next_open_sweep() {
    // A child forked while the lock is held keeps a descriptor of the same open file
    // description until it execs; a duplicate stands in for it (#4071).
    let root = tempfile::tempdir().unwrap();
    let schema = SchemaName::for_space(&[0x22u8; 32], "shared");
    let cache = LocalIndexCache::open(root.path(), "main", &schema, Arc::default()).unwrap();
    let held = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(cache.space_dir().join(SWEEP_LOCK_FILE))
        .unwrap();
    held.lock_shared().unwrap();
    let inherited = held.try_clone().unwrap();
    let orphan = cache.space_dir().join(".tmp-left-by-a-crash");
    std::fs::write(&orphan, b"stale").unwrap();
    drop(HeldSweepLock(held));
    let _reopened = LocalIndexCache::open(root.path(), "main", &schema, Arc::default()).unwrap();
    assert!(
        !orphan.exists(),
        "the sweep must run once the lock is released, whatever still shares its description"
    );
    drop(inherited);
}
