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
        from: None,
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
    // The suggestion names the checkout that refused it, as it was given, and the way around it.
    // The temporary directory's path is the given form: on macOS `/var` is a link to
    // `/private/var`, so its canonical form differs (#3897). The given form is a suffix of the
    // canonical one there, so this cannot tell them apart; the next test pins the given form.
    assert!(error.suggestion.contains("--data"), "{error}");
    assert!(
        error.suggestion.contains(&dir.path().display().to_string()),
        "{error}"
    );
}

#[cfg(unix)]
#[test]
fn a_checkout_reached_through_a_link_is_named_as_it_was_given() {
    // The same shape as macOS's `/var` -> `/private/var`, on any Unix (#3897).
    let root = tempfile::tempdir().unwrap();
    let real = root.path().join("real");
    std::fs::create_dir_all(real.join(".git")).unwrap();
    let named = root.path().join("named");
    std::os::unix::fs::symlink(&real, &named).unwrap();
    let path = write(&named, "invented.json", b"[]");
    let error = verify_file(&path, &pin_for("invented.json", b"[]")).unwrap_err();
    assert_eq!(error.code, "DATASET_INSIDE_CHECKOUT");
    assert!(
        error.suggestion.contains(&named.display().to_string()),
        "{error}"
    );
    assert!(
        !error.suggestion.contains(&real.display().to_string()),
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

    // PAWS-Wiki: the authors' dev and test files, each made from a pinned Parquet file.
    let paws = pins.dataset("paws-wiki").unwrap();
    assert_eq!(paws.units, 16_000);
    assert_eq!(
        paws.licence,
        "Any purpose, acknowledgement of Google appreciated"
    );
    let names: Vec<&str> = paws.files.iter().map(|file| file.name.as_str()).collect();
    assert_eq!(names, ["dev.tsv", "test.tsv"]);
    assert_eq!(
        paws.single_file().unwrap_err().code,
        "PINS_INVALID",
        "two files"
    );
    for file in &paws.files {
        let from = file.from.as_ref().unwrap();
        assert!(from.name.ends_with(".parquet"), "{}", from.name);
        assert!(
            file.url.ends_with(&format!("/{}", from.name)),
            "{}",
            file.url
        );
        assert!(file.url.contains("/resolve/161ece95"), "a fixed revision");
    }
    // TaPaCo English: en.txt from the Zenodo record's archive.
    let tapaco = pins.dataset("tapaco-en").unwrap();
    assert_eq!(tapaco.units, 62_045);
    assert_eq!(tapaco.licence, "CC BY 2.0");
    let file = tapaco.single_file().unwrap();
    assert_eq!(file.from.as_ref().unwrap().name, "tapaco_v1.0.zip");
    assert!(file.url.starts_with("https://zenodo.org/records/3707949/"));
}

/// A one-file dataset's digest is its file's SHA-256; a dataset of several files is named by the
/// SHA-256 of their `sha256sum` lines, so `sha256sum dev.tsv test.tsv | sha256sum` gives it.
#[test]
fn a_dataset_of_several_files_is_named_by_its_sha256sum_lines() {
    use umbel_bench::pins::dataset_digest;
    let pins = Pins::builtin().unwrap();
    let longmemeval = pins.dataset("longmemeval-s").unwrap();
    assert_eq!(
        longmemeval.digest(),
        longmemeval.single_file().unwrap().sha256
    );
    let paws = pins.dataset("paws-wiki").unwrap();
    let lines: String = paws
        .files
        .iter()
        .map(|file| format!("{}  {}\n", file.sha256, file.name))
        .collect();
    let expected: String = Sha256::digest(lines.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(paws.digest(), expected);
    assert_eq!(
        paws.digest(),
        "9d3a946898f707ed2a023c92319a448a7aed3794b01fa2bb4b2ce59474b6ba3d"
    );
    assert_ne!(
        dataset_digest([("a", "1"), ("b", "2")]),
        dataset_digest([("b", "2"), ("a", "1")]),
        "the order is part of the digest"
    );
}

#[test]
fn data_given_a_different_number_of_times_than_the_pinned_files_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let one = write(dir.path(), "dev.tsv", b"invented");
    let one = one.to_str().unwrap();
    let (success, body) = run_cli(&["dataset-verify", "--dataset", "paws-wiki", "--data", one]);
    assert!(!success);
    assert_eq!(body["error"]["code"], "DATASET_FILES_MISMATCH");
    assert!(
        body["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("dev.tsv, test.tsv"),
        "{body}"
    );
}

#[test]
fn a_derived_file_that_differs_from_its_pin_says_how_to_make_it_again() {
    let dir = tempfile::tempdir().unwrap();
    let data = write(dir.path(), "en.txt", b"1\t1\tinvented\t\t\n");
    let (success, body) = run_cli(&[
        "dataset-verify",
        "--dataset",
        "tapaco-en",
        "--data",
        data.to_str().unwrap(),
    ]);
    assert!(!success);
    assert_eq!(body["error"]["code"], "DATASET_SIZE_MISMATCH");
    let suggestion = body["error"]["suggestion"].as_str().unwrap();
    assert!(
        suggestion.contains("tapaco_v1.0.zip") && suggestion.contains("README"),
        "{suggestion}"
    );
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
    // A source's digest is held to the same form.
    let short_source = good.replace("sha256 = \"7760d829", "sha256 = \"7760");
    assert_eq!(Pins::parse(&short_source).unwrap_err().code, "PINS_INVALID");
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
