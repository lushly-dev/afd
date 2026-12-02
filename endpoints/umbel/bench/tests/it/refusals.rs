//! The harness's refusals: a dataset file whose size or digest differs from its pin, one inside a
//! git checkout, and a usage error. Every file here is invented, in a temporary directory.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};
use umbel_bench::pins::{FilePin, Pins, read_verified, refuse_inside_git_checkout, verify_file};

fn pin_for(name: &str, bytes: &[u8]) -> FilePin {
    FilePin {
        name: name.to_owned(),
        url: "https://example.invalid/invented.json".to_owned(),
        size: bytes.len() as u64,
        sha256: Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    }
}

fn write(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, bytes).unwrap();
    path
}

fn run_cli(args: &[&str]) -> (bool, Value) {
    let output = Command::new(env!("CARGO_BIN_EXE_umbel-bench"))
        .args(args)
        .output()
        .unwrap();
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    (output.status.success(), body)
}

#[test]
fn a_file_that_matches_its_pin_is_accepted() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "invented.json", b"[]");
    let verified = verify_file(&path, &pin_for("invented.json", b"[]")).unwrap();
    assert_eq!(verified.size, 2);
    assert_eq!(verified.path, path.canonicalize().unwrap());
    let (again, bytes) = read_verified(&path, &pin_for("invented.json", b"[]")).unwrap();
    assert_eq!((again, bytes), (verified, b"[]".to_vec()));
}

#[test]
fn a_file_whose_digest_differs_from_its_pin_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    // The same size as the pinned bytes, so only the digest tells them apart.
    let path = write(dir.path(), "invented.json", b"[1]");
    let pin = pin_for("invented.json", b"[2]");
    for error in [
        verify_file(&path, &pin).unwrap_err(),
        read_verified(&path, &pin).unwrap_err(),
    ] {
        assert_eq!(error.code, "DATASET_DIGEST_MISMATCH");
        assert!(error.message.contains(&pin.sha256), "{error}");
        assert!(error.suggestion.contains(&pin.url), "{error}");
    }
}

#[test]
fn the_cli_refuses_a_file_that_is_not_the_pinned_dataset() {
    let dir = tempfile::tempdir().unwrap();
    let invented = format!("[{}]", crate::question("q1", "multi-session", 1));
    let path = write(
        dir.path(),
        "longmemeval_s_cleaned.json",
        invented.as_bytes(),
    );
    let data = path.to_str().unwrap();
    for command in ["dataset-verify", "split-cut", "split-check"] {
        let (success, body) = run_cli(&[command, "--dataset", "longmemeval-s", "--data", data]);
        assert!(!success, "{command} accepted an unpinned file");
        assert_eq!(body["success"], false);
        // Smaller than the pinned file, so refused on its size before it is hashed or read.
        assert_eq!(
            body["error"]["code"], "DATASET_SIZE_MISMATCH",
            "{command}: {body}"
        );
    }
}

#[test]
fn a_file_whose_size_differs_from_its_pin_is_refused_even_when_its_digest_matches() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "invented.json", b"[]");
    let mut pin = pin_for("invented.json", b"[]");
    pin.size += 1;
    for error in [
        verify_file(&path, &pin).unwrap_err(),
        read_verified(&path, &pin).unwrap_err(),
    ] {
        assert_eq!(error.code, "DATASET_SIZE_MISMATCH");
        assert!(error.suggestion.contains(&pin.url), "{error}");
    }
}

#[test]
fn a_bare_call_is_a_usage_error_too() {
    let output = Command::new(env!("CARGO_BIN_EXE_umbel-bench"))
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["error"]["code"], "USAGE_INVALID", "{body}");
    assert_eq!(body["error"]["message"], "a command is required", "{body}");
}

#[cfg(unix)]
#[test]
fn a_folder_link_inside_a_checkout_to_a_folder_outside_it_is_refused() {
    // `repo/linked -> ../cache`: staging `repo/linked` would commit the path it names.
    let dir = tempfile::tempdir().unwrap();
    let checkout = dir.path().join("repo");
    std::fs::create_dir_all(checkout.join(".git")).unwrap();
    std::fs::create_dir(dir.path().join("cache")).unwrap();
    write(&dir.path().join("cache"), "invented.json", b"[]");
    std::os::unix::fs::symlink(dir.path().join("cache"), checkout.join("linked")).unwrap();
    let path = checkout.join("linked").join("invented.json");
    let error = verify_file(&path, &pin_for("invented.json", b"[]")).unwrap_err();
    assert_eq!(error.code, "DATASET_INSIDE_CHECKOUT");
    // Through the link and back out with `..`, it names the folder outside, as the system does.
    let back_out = checkout
        .join("linked")
        .join("..")
        .join("cache")
        .join("invented.json");
    verify_file(&back_out, &pin_for("invented.json", b"[]")).unwrap();
}

#[test]
fn a_relative_path_out_of_a_checkout_is_not_refused() {
    // `../cache/invented.json`, given from inside a checkout, names a file outside it.
    let dir = tempfile::tempdir().unwrap();
    let checkout = dir.path().join("repo");
    std::fs::create_dir_all(checkout.join(".git")).unwrap();
    std::fs::create_dir(dir.path().join("cache")).unwrap();
    write(&dir.path().join("cache"), "invented.json", b"[]");
    let output = Command::new(env!("CARGO_BIN_EXE_umbel-bench"))
        .current_dir(&checkout)
        .args(["dataset-verify", "--dataset", "longmemeval-s", "--data"])
        .arg(Path::new("..").join("cache").join("invented.json"))
        .output()
        .unwrap();
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    // Past the checkout check, then refused on size: it is not the pinned file.
    assert_eq!(body["error"]["code"], "DATASET_SIZE_MISMATCH", "{body}");
}

#[test]
fn a_usage_error_is_one_json_object_with_a_suggestion() {
    let output = Command::new(env!("CARGO_BIN_EXE_umbel-bench"))
        .args(["dataset-verify"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["success"], false);
    assert_eq!(body["error"]["code"], "USAGE_INVALID", "{body}");
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("--dataset"),
        "{body}"
    );
    assert!(
        body["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("--help"),
        "{body}"
    );
}

#[test]
fn a_path_inside_a_git_checkout_is_refused_even_when_its_digest_matches() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join(".git")).unwrap();
    std::fs::create_dir(dir.path().join("cache")).unwrap();
    let path = write(&dir.path().join("cache"), "invented.json", b"[]");
    let error = verify_file(&path, &pin_for("invented.json", b"[]")).unwrap_err();
    assert_eq!(error.code, "DATASET_INSIDE_CHECKOUT");
    // The suggestion names the checkout that refused it and the way around it.
    assert!(error.suggestion.contains("--data"), "{error}");
    let checkout = dir.path().canonicalize().unwrap();
    assert!(
        error.suggestion.contains(&checkout.display().to_string()),
        "{error}"
    );
}

#[cfg(unix)]
#[test]
fn a_link_inside_a_checkout_to_a_file_outside_it_is_refused() {
    // Staging the link would commit the path it names.
    let outside = tempfile::tempdir().unwrap();
    let target = write(outside.path(), "invented.json", b"[]");
    let checkout = tempfile::tempdir().unwrap();
    std::fs::create_dir(checkout.path().join(".git")).unwrap();
    let link = checkout.path().join("invented.json");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let error = verify_file(&link, &pin_for("invented.json", b"[]")).unwrap_err();
    assert_eq!(error.code, "DATASET_INSIDE_CHECKOUT");
}

#[test]
fn a_path_inside_a_linked_worktree_is_refused() {
    // A linked worktree's `.git` is a file that points at the main checkout.
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        ".git",
        b"gitdir: /invented/main/.git/worktrees/w\n",
    );
    let path = write(dir.path(), "invented.json", b"[]");
    assert_eq!(
        refuse_inside_git_checkout(&path).unwrap_err().code,
        "DATASET_INSIDE_CHECKOUT"
    );
}

#[test]
fn a_path_inside_this_checkout_is_refused() {
    let inside = Path::new(env!("CARGO_MANIFEST_DIR")).join("datasets.toml");
    assert_eq!(
        refuse_inside_git_checkout(&inside).unwrap_err().code,
        "DATASET_INSIDE_CHECKOUT"
    );
    let (success, body) = run_cli(&[
        "dataset-verify",
        "--dataset",
        "longmemeval-s",
        "--data",
        inside.to_str().unwrap(),
    ]);
    assert!(!success);
    assert_eq!(body["error"]["code"], "DATASET_INSIDE_CHECKOUT", "{body}");
}

#[cfg(unix)]
#[test]
fn a_link_from_outside_into_a_checkout_is_refused() {
    let checkout = tempfile::tempdir().unwrap();
    std::fs::create_dir(checkout.path().join(".git")).unwrap();
    let target = write(checkout.path(), "invented.json", b"[]");
    let outside = tempfile::tempdir().unwrap();
    let link = outside.path().join("invented.json");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    assert_eq!(
        refuse_inside_git_checkout(&link).unwrap_err().code,
        "DATASET_INSIDE_CHECKOUT"
    );
}

#[test]
fn a_missing_file_is_refused_with_where_to_get_it() {
    let dir = tempfile::tempdir().unwrap();
    let error = refuse_inside_git_checkout(&dir.path().join("absent.json")).unwrap_err();
    assert_eq!(error.code, "DATASET_NOT_FOUND");
    assert!(error.suggestion.contains("README"), "{error}");
}

#[test]
fn the_pins_parse_and_name_their_datasets() {
    let pins = Pins::builtin().unwrap();
    let longmemeval = pins.dataset("longmemeval-s").unwrap();
    assert_eq!(longmemeval.units, 500);
    assert_eq!(longmemeval.licence, "MIT");
    let file = longmemeval.single_file().unwrap();
    assert!(file.url.starts_with("https://"));
    assert!(file.url.ends_with(&format!("/{}", file.name)));
    let unknown = pins.dataset("invented").unwrap_err();
    assert_eq!(unknown.code, "DATASET_UNKNOWN");
    assert!(unknown.suggestion.contains("longmemeval-s"), "{unknown}");
}

#[test]
fn pins_that_are_not_well_formed_are_refused() {
    let good = umbel_bench::pins::DATASETS_TOML;
    let short_digest = good.replace("sha256 = \"d6f21ea9", "sha256 = \"d6f2");
    assert_eq!(Pins::parse(&short_digest).unwrap_err().code, "PINS_INVALID");
    let upper = good.replace("d6f21ea9", "D6F21EA9");
    assert_eq!(Pins::parse(&upper).unwrap_err().code, "PINS_INVALID");
    let twice = format!("{good}\n{}", &good[good.find("[[dataset]]").unwrap()..]);
    assert_eq!(Pins::parse(&twice).unwrap_err().code, "PINS_INVALID");
}

// The invented paths are absolute on Unix only.
#[cfg(unix)]
#[test]
fn the_cache_directory_follows_xdg() {
    use std::ffi::OsString;
    use umbel_bench::pins::cache_dir;

    let xdg = |path: &str| Some(OsString::from(path));
    assert_eq!(
        cache_dir(
            "longmemeval-s",
            xdg("/invented/cache"),
            xdg("/invented/home")
        ),
        Some(PathBuf::from("/invented/cache/umbel-bench/longmemeval-s"))
    );
    // A relative XDG_CACHE_HOME is ignored, as the XDG specification says.
    assert_eq!(
        cache_dir("longmemeval-s", xdg("relative"), xdg("/invented/home")),
        Some(PathBuf::from(
            "/invented/home/.cache/umbel-bench/longmemeval-s"
        ))
    );
    assert_eq!(cache_dir("longmemeval-s", None, None), None);
}
