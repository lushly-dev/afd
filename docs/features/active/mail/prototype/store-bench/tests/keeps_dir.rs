//! The benchmark leaves a folder it did not create alone.
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn folder(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "store-bench-test-{}-{nanos}-{name}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn run(dir: &Path) -> bool {
    Command::new(env!("CARGO_BIN_EXE_loam_mail_store_bench"))
        .args(["--messages", "50", "--dir"])
        .arg(dir)
        .output()
        .unwrap()
        .status
        .success()
}

fn entry_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn control_a_new_folder_works() {
    let dir = folder("new");
    let ok = run(&dir);
    let created = dir.is_dir();
    let entries = if created {
        entry_names(&dir)
    } else {
        Vec::new()
    };
    let _ = fs::remove_dir_all(&dir);
    assert!(ok, "running with a new --dir should succeed");
    assert!(created, "running with a new --dir should create it");
    assert!(
        entries.is_empty(),
        "run subfolder should be removed after exit, found: {entries:?}"
    );
}

#[test]
fn a_file_already_in_the_folder_is_kept() {
    let dir = folder("held");
    fs::create_dir_all(dir.join("index")).unwrap();
    let note = dir.join("note.txt");
    let existing_db = dir.join("mail.sqlite3");
    let existing_index_file = dir.join("index").join("keep.txt");
    fs::write(&note, "mine").unwrap();
    fs::write(&existing_db, "existing-db").unwrap();
    fs::write(&existing_index_file, "existing-index").unwrap();

    let ok = run(&dir);
    let note_text = fs::read_to_string(&note).ok();
    let db_text = fs::read_to_string(&existing_db).ok();
    let index_text = fs::read_to_string(&existing_index_file).ok();
    let entries = if dir.exists() {
        entry_names(&dir)
    } else {
        Vec::new()
    };
    let _ = fs::remove_dir_all(&dir);

    assert!(ok, "running with an existing --dir should succeed");
    assert_eq!(
        note_text.as_deref(),
        Some("mine"),
        "the benchmark deleted or modified a file it did not make"
    );
    assert_eq!(
        db_text.as_deref(),
        Some("existing-db"),
        "the benchmark modified an existing mail.sqlite3 in --dir"
    );
    assert_eq!(
        index_text.as_deref(),
        Some("existing-index"),
        "the benchmark modified an existing index/ folder in --dir"
    );
    assert_eq!(
        entries,
        vec!["index", "mail.sqlite3", "note.txt"],
        "the benchmark left its own run subfolder behind"
    );
}

#[test]
fn default_folder_works() {
    let temp = folder("default-temp");
    fs::create_dir_all(&temp).unwrap();
    let sentinel = temp.join("sentinel.txt");
    fs::write(&sentinel, "keep").unwrap();

    let output = Command::new(env!("CARGO_BIN_EXE_loam_mail_store_bench"))
        .args(["--messages", "50"])
        .env("TMPDIR", &temp)
        .env("TMP", &temp)
        .env("TEMP", &temp)
        .output()
        .unwrap();

    let sentinel_text = fs::read_to_string(&sentinel).ok();
    let entries = if temp.exists() {
        entry_names(&temp)
    } else {
        Vec::new()
    };
    let _ = fs::remove_dir_all(&temp);

    assert!(
        output.status.success(),
        "running with default temp folder failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(parsed["tool"], "loam_mail_store_bench");
    assert_eq!(parsed["messages"], 50);
    assert!(parsed["thresholds"]["list_p95_ms"].is_object());
    assert!(parsed["thresholds"]["search_p95_ms"].is_object());
    assert!(parsed["thresholds"]["import_per_second"].is_object());
    assert!(parsed["thresholds"]["size_ratio"].is_object());
    assert_eq!(sentinel_text.as_deref(), Some("keep"));
    assert_eq!(
        entries,
        vec!["sentinel.txt"],
        "default run folder should be removed after exit"
    );
}

#[test]
fn empty_dir_flag_is_rejected() {
    let cwd = folder("empty-dir-cwd");
    fs::create_dir_all(&cwd).unwrap();

    let output = Command::new(env!("CARGO_BIN_EXE_loam_mail_store_bench"))
        .current_dir(&cwd)
        .args(["--messages", "50", "--dir", ""])
        .output()
        .unwrap();

    let entries = entry_names(&cwd);
    let _ = fs::remove_dir_all(&cwd);

    assert!(
        !output.status.success(),
        "an empty --dir value should fail rather than writing in the working directory"
    );
    assert!(
        entries.is_empty(),
        "empty --dir should not create anything in the working directory, found: {entries:?}"
    );
}

#[test]
fn existing_folder_kept_when_out_write_fails() {
    let dir = folder("out-fail");
    fs::create_dir_all(&dir).unwrap();
    let note = dir.join("note.txt");
    fs::write(&note, "mine").unwrap();
    let bad_out = dir.join("missing-parent").join("results.json");

    let output = Command::new(env!("CARGO_BIN_EXE_loam_mail_store_bench"))
        .args(["--messages", "50", "--dir"])
        .arg(&dir)
        .arg("--out")
        .arg(&bad_out)
        .output()
        .unwrap();

    let note_text = fs::read_to_string(&note).ok();
    let entries = if dir.exists() {
        entry_names(&dir)
    } else {
        Vec::new()
    };
    let _ = fs::remove_dir_all(&dir);

    assert!(
        !output.status.success(),
        "writing to a non-existent --out parent should fail"
    );
    assert_eq!(
        note_text.as_deref(),
        Some("mine"),
        "existing files must survive when --out fails"
    );
    assert_eq!(
        entries,
        vec!["note.txt"],
        "a failed --out write must not leave the run subfolder behind"
    );
}
