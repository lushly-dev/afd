//! An import whose memory half fails after `store.sqlite3` committed returns both databases to
//! the empty state it found them in (phase 6 section 3.3, `archive`: "writing nothing"). No
//! input reaches that failure past the import's own checks, so a child process runs the import
//! with the `testkit` point `import-memory` failing (`UMBEL_TEST_FAIL_AT`), and the parent reads
//! what it left (#3376's carried item).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::{Backend, Expect, ListQuery, ReaderFilter, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

const CHILD_DIR: &str = "UMBEL_IMPORT_ROLLBACK_CHILD";

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 5_000,
    }
}

fn export(backend: &EmbeddedBackend) -> Vec<ArchiveItem> {
    let space = backend.open_space("main").expect("the source");
    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");
    items
}

fn seed(dir: &Path) {
    let space = EmbeddedBackend::new(dir, opts())
        .open_space("main")
        .expect("the source");
    for n in 0..3 {
        let id = format!("notes/doc-{n}");
        space
            .documents
            .put_document(
                samples::document(&id, &["space"], "kept text", "t"),
                Expect::Absent,
            )
            .expect("put");
    }
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Fact",
                "a memory",
            )],
        ))
        .expect("memory write");
}

/// The child: import the source's export into the target, the memory half failing.
#[test]
fn import_child() {
    let Ok(dir) = std::env::var(CHILD_DIR) else {
        return;
    };
    let dir = PathBuf::from(dir);
    let items = export(&EmbeddedBackend::new(dir.join("src"), opts()));
    let target = EmbeddedBackend::new(dir.join("dst"), opts())
        .provision_space("main")
        .expect("the target");
    let mut stream = items.into_iter().map(Ok);
    match target.admin.import(&mut stream) {
        Err(StoreError::Io(why)) if why.contains("import-memory") => {
            println!("UMBEL-IMPORT failed")
        }
        other => println!("UMBEL-IMPORT {other:?}"),
    }
}

#[test]
fn an_import_whose_memory_half_fails_late_leaves_the_space_empty() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_FAIL_AT", "import-memory")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the child");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        stdout.contains("UMBEL-IMPORT failed"),
        "the import did not fail late: {stdout}"
    );
    // `store.sqlite3` had committed: the rollback emptied it, and memory is as it was.
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.open_space("main").expect("the target reopens");
    let derivation = ReaderFilter::derivation();
    assert_eq!(
        space.documents.head().expect("head"),
        0,
        "no change is left"
    );
    assert!(
        space
            .documents
            .list_documents(&ListQuery::all(10), &derivation)
            .expect("list")
            .items
            .is_empty(),
        "no document is left"
    );
    assert!(
        matches!(space.memory.head(), Err(StoreError::NotProvisioned) | Ok(0)),
        "no memory is left"
    );
    assert!(
        !dst.space_dir("main").join("store/memory.sqlite3").exists(),
        "the memory database the import made is gone"
    );
    // Nothing was left behind: the same export imports whole now.
    let items = export(&EmbeddedBackend::new(dir.path().join("src"), opts()));
    let mut stream = items.into_iter().map(Ok);
    space
        .admin
        .import(&mut stream)
        .expect("the import after the rollback");
    assert_eq!(space.documents.head().expect("head"), 3);
}
