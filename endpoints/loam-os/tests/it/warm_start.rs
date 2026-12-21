//! Starting machines from checkpoints, warm checkouts, cold fallbacks, baseline-subtracted disk
//! quotas, `UV_CACHE_DIR`, and retiring the shared `downloads` cache (M2 step 4, #4876).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use afd::CommandResult;
use loam_os_host::records::{
    CheckpointRecord, CheckpointState, ImageRecord, MachineState, RECORD_VERSION, Records,
};
use loam_os_host::runtime::{
    CACHE_LABEL, Runtime, cache_volume_name, checkpoint_volumes, container_name, volume_name,
};
use loam_os_host::source::{GitMirror, Source, checkout_commands, warm_checkout_commands};
use serde_json::{Value, json};

use crate::support::call_as;
use crate::support::fakes::StepScript;
use crate::support::fixture::{self, HOST_ID, Seeded};

const PINNED_DIGEST: &str =
    "sha256:9b2d6c4e8f0a1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c";
const OLD_DIGEST: &str = "sha256:1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d";
const CP_HEAD: &str = "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e";
const BRANCH_HEAD: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";
const ALT_BASE: &str = "7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d";
const GB: u64 = 1_000_000_000;

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "warm-start", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

async fn refused(host: &umbel::Host, name: &str, input: Value) -> afd::CommandError {
    let result = call(host, name, input).await;
    assert!(
        !result.success,
        "{name} should have been refused: {result:?}"
    );
    result.error.expect("refusal carries an error")
}

fn warm_with(edit: impl FnOnce(&mut Value)) -> Seeded {
    let mut fx = fixture::load("fixtures/warm.json", Some("host.json"));
    edit(&mut fx);
    fixture::seed(&fx)
}

fn seed_checkpoint(
    seeded: &Seeded,
    id: &str,
    repository: &str,
    image_digest: &str,
    created_at: &str,
    state: CheckpointState,
    mount_bytes: BTreeMap<String, u64>,
) -> CheckpointRecord {
    let volumes = checkpoint_volumes(id);
    for (mount, vol) in &volumes {
        let bytes = mount_bytes.get(mount).copied().unwrap_or(0);
        seeded.runtime.hold_volume(vol, id, bytes);
    }
    let total: u64 = mount_bytes.values().sum();
    let record = CheckpointRecord {
        v: RECORD_VERSION,
        id: id.to_owned(),
        repository: repository.to_owned(),
        head: CP_HEAD.to_owned(),
        base: CP_HEAD.to_owned(),
        image: ImageRecord {
            name: "example-image".to_owned(),
            digest: image_digest.to_owned(),
        },
        digest: (state == CheckpointState::Ready).then(|| format!("sha256:{}", "c".repeat(64))),
        size_bytes: (state == CheckpointState::Ready).then_some(total),
        mount_bytes,
        volumes,
        machine: Some("m-main".to_owned()),
        run: Some("r-30".to_owned()),
        dispatch_id: Some(format!("d-{id}")),
        created_at: Some(created_at.to_owned()),
        state,
    };
    seeded.records.put_checkpoint(&record).unwrap();
    record
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "test")
        .env("GIT_AUTHOR_EMAIL", "test@example.test")
        .env("GIT_COMMITTER_NAME", "test")
        .env("GIT_COMMITTER_EMAIL", "test@example.test")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn commit(dir: &Path, path: &str, text: &str) -> String {
    let full = dir.join(path);
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&full, text).unwrap();
    git(dir, &["add", "--force", path]);
    git(dir, &["commit", "--quiet", "-m", path]);
    git(dir, &["rev-parse", "HEAD"])
}

fn run_git_commands(commands: Vec<Vec<String>>) {
    for args in commands {
        if args.first().map(String::as_str) == Some("rm") && cfg!(windows) {
            let path = Path::new(&args[2]);
            if path.exists() {
                std::fs::remove_dir_all(path).unwrap();
            }
            continue;
        }
        let output = Command::new(&args[0])
            .args(&args[1..])
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

fn object_set(dir: &Path) -> BTreeSet<String> {
    git(
        dir,
        &[
            "cat-file",
            "--batch-all-objects",
            "--batch-check=%(objectname)",
        ],
    )
    .lines()
    .map(str::to_owned)
    .collect()
}

fn reachable_set(dir: &Path, commits: &[&str]) -> BTreeSet<String> {
    let mut args = vec!["rev-list", "--objects"];
    args.extend_from_slice(commits);
    git(dir, &args)
        .lines()
        .map(|line| line.split(' ').next().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn machine_create_from_stale_checkpoint_refuses_before_allocating_volumes() {
    let seeded = warm_with(|fx| {
        fx["machines"] = json!([{
            "id": "m-broken",
            "repository": "example-repo",
            "for": "fix/stale",
            "size": "standard",
            "state": "broken",
        }]);
        fx["runs"] = json!([]);
        fx["checkpointList"] = json!([]);
    });
    seeded.started().await;
    seed_checkpoint(
        &seeded,
        "c-stale",
        "example-repo",
        OLD_DIGEST,
        "2030-02-03T08:00:00Z",
        CheckpointState::Ready,
        BTreeMap::new(),
    );
    let before = seeded.runtime.listed();

    // Both explicit stale id and `"current"` (when only stale checkpoints exist) must refuse
    // `CHECKPOINT_STALE` with zero volumes/containers allocated and the broken machine intact.
    for requested in ["c-stale", "current"] {
        let err = refused(
            &seeded.host,
            "machine-create",
            json!({
                "repository": "example-repo",
                "for": "fix/stale",
                "checkpoint": requested,
            }),
        )
        .await;
        assert_eq!(err.code, "CHECKPOINT_STALE", "{requested}: {err:?}");
        assert!(
            err.suggestion
                .as_deref()
                .unwrap_or("")
                .contains("checkpoint-create"),
            "{requested}: {err:?}"
        );
        assert_eq!(
            seeded.runtime.listed(),
            before,
            "{requested}: no volumes or containers may be allocated"
        );
        assert!(seeded.runtime.specs().is_empty());
        assert_eq!(
            seeded.records.machine("m-broken").unwrap().unwrap().state,
            MachineState::Broken,
            "{requested}: broken machine must not be replaced before checkpoint validation"
        );
    }
}

#[tokio::test]
async fn machine_create_from_missing_creating_or_foreign_checkpoint_refuses_before_allocating_volumes()
 {
    let seeded = warm_with(|fx| {
        let mut other = fx["repositories"][0].clone();
        other["name"] = json!("other-repo");
        fx["repositories"].as_array_mut().unwrap().push(other);
        fx["machines"] = json!([{
            "id": "m-broken",
            "repository": "example-repo",
            "for": "fix/missing",
            "size": "standard",
            "state": "broken",
        }]);
        fx["runs"] = json!([]);
        fx["checkpointList"] = json!([]);
    });
    seeded.started().await;

    // A ready checkpoint belonging to ANOTHER repository on the SAME pinned image, plus an
    // unfinished `Creating` checkpoint on `example-repo`.
    seed_checkpoint(
        &seeded,
        "c-foreign",
        "other-repo",
        PINNED_DIGEST,
        "2030-02-03T09:00:00Z",
        CheckpointState::Ready,
        BTreeMap::new(),
    );
    seed_checkpoint(
        &seeded,
        "c-creating",
        "example-repo",
        PINNED_DIGEST,
        "2030-02-03T09:30:00Z",
        CheckpointState::Creating,
        BTreeMap::new(),
    );
    let before = seeded.runtime.listed();

    for requested in ["c-does-not-exist", "current", "c-creating", "c-foreign"] {
        let err = refused(
            &seeded.host,
            "machine-create",
            json!({
                "repository": "example-repo",
                "for": "fix/missing",
                "checkpoint": requested,
            }),
        )
        .await;
        assert_eq!(err.code, "NOT_FOUND", "{requested}: {err:?}");
        assert!(
            err.suggestion
                .as_deref()
                .unwrap_or("")
                .contains("checkpoint-list"),
            "{requested}: {err:?}"
        );
        assert_eq!(
            seeded.runtime.listed(),
            before,
            "{requested}: no volumes or containers may be allocated"
        );
        assert!(seeded.runtime.specs().is_empty());
        assert_eq!(
            seeded.records.machine("m-broken").unwrap().unwrap().state,
            MachineState::Broken
        );
    }
}

#[tokio::test]
async fn machine_create_from_checkpoint_refuses_on_podman() {
    let seeded = warm_with(|fx| {
        fx["host"]["runtime"]["kind"] = json!("podman");
        fx["machines"] = json!([]);
        fx["runs"] = json!([]);
    });
    seeded.started().await;
    seed_checkpoint(
        &seeded,
        "c-ready",
        "example-repo",
        PINNED_DIGEST,
        "2030-02-03T09:00:00Z",
        CheckpointState::Ready,
        BTreeMap::new(),
    );
    let before = seeded.runtime.listed();
    let err = refused(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/podman",
            "checkpoint": "current",
        }),
    )
    .await;
    assert_eq!(err.code, "CHECKPOINTS_UNSUPPORTED", "{err:?}");
    assert!(err.message.contains("podman"), "{err:?}");
    assert_eq!(seeded.runtime.listed(), before);
    assert!(seeded.runtime.specs().is_empty());
}

#[tokio::test]
async fn machine_create_from_checkpoint_repeat_and_mismatch() {
    let seeded = warm_with(|fx| {
        fx["machines"] = json!([]);
        fx["runs"] = json!([]);
        fx["checkpointList"] = json!([]);
    });
    seeded.started().await;
    seed_checkpoint(
        &seeded,
        "c-first",
        "example-repo",
        PINNED_DIGEST,
        "2030-02-03T09:00:00Z",
        CheckpointState::Ready,
        BTreeMap::new(),
    );
    seed_checkpoint(
        &seeded,
        "c-second",
        "example-repo",
        PINNED_DIGEST,
        "2030-02-03T09:30:00Z",
        CheckpointState::Ready,
        BTreeMap::new(),
    );

    let made = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/repeat",
            "checkpoint": "current",
        }),
    )
    .await;
    assert_eq!(made["created"], true);
    let id = made["machine"]["id"].as_str().unwrap().to_owned();
    assert_eq!(made["machine"]["from"]["checkpoint"], "c-second");
    let listed_after_create = seeded.runtime.listed();

    // Repeat with `"current"` or explicit `"c-second"` returns `created: false` with no new clone.
    for requested in ["current", "c-second"] {
        let again = ok(
            &seeded.host,
            "machine-create",
            json!({
                "repository": "example-repo",
                "for": "fix/repeat",
                "checkpoint": requested,
            }),
        )
        .await;
        assert_eq!(again["created"], false, "{requested}: {again}");
        assert_eq!(again["machine"]["id"], id);
        assert_eq!(seeded.runtime.listed(), listed_after_create);
    }

    // Mismatch: requesting a different checkpoint id or omitting `checkpoint` returns `ALREADY_EXISTS`.
    for input in [
        json!({ "repository": "example-repo", "for": "fix/repeat", "checkpoint": "c-first" }),
        json!({ "repository": "example-repo", "for": "fix/repeat" }),
    ] {
        let err = refused(&seeded.host, "machine-create", input.clone()).await;
        assert_eq!(err.code, "ALREADY_EXISTS", "{input}: {err:?}");
        assert_eq!(err.details.as_ref().unwrap()["machineId"], id);
        assert_eq!(seeded.runtime.listed(), listed_after_create);
    }
}

#[tokio::test]
async fn machine_from_checkpoint_has_private_mounts_from_metadata_journal_hygiene_and_clean_destroy()
 {
    let seeded = warm_with(|fx| {
        fx["capacity"]["machines"]["max"] = json!(4);
    });
    seeded.started().await;
    seeded.runtime.release_steps();

    // Create a real checkpoint from the fixture's passing `m-main` machine.
    let cp = ok(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(cp["created"], true);
    let cp_id = cp["checkpoint"]["id"].as_str().unwrap().to_owned();
    let cp_vols: Vec<String> = checkpoint_volumes(&cp_id).into_values().collect();

    // Start two warm machines from the checkpoint (using the explicit id to verify journal hygiene).
    let m1_res = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/branch-1",
            "checkpoint": cp_id,
        }),
    )
    .await;
    let m2_res = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/branch-2",
            "checkpoint": "current",
        }),
    )
    .await;
    let m1 = m1_res["machine"]["id"].as_str().unwrap().to_owned();
    let m2 = m2_res["machine"]["id"].as_str().unwrap().to_owned();

    // Both report `access: "private"` on every mount and `from { checkpoint, head }`.
    for res in [&m1_res, &m2_res] {
        assert_eq!(
            res["machine"]["mounts"],
            json!([
                { "name": "work", "kind": "work", "access": "private" },
                { "name": "build", "kind": "build", "access": "private" },
                { "name": "downloads", "kind": "cache", "access": "private" },
            ])
        );
        assert_eq!(
            res["machine"]["from"],
            json!({ "checkpoint": cp_id, "head": CP_HEAD })
        );
    }
    let got = ok(&seeded.host, "machine-get", json!({ "id": m1 })).await;
    assert_eq!(
        got["machine"]["from"],
        json!({ "checkpoint": cp_id, "head": CP_HEAD })
    );

    // Journal hygiene: `machine-create` is `JournalPolicy::Required` keeping only `ttlMinutes`, so
    // the caller's `checkpoint` input string must not appear in journal entries or WAL.
    let journal = std::fs::read_to_string(seeded.root.join("state").join("journal.jsonl"))
        .unwrap_or_default();
    let ahead = serde_json::to_string(&seeded.storage.ahead()).unwrap();
    for line in journal.lines() {
        let entry: Value = serde_json::from_str(line).unwrap();
        if entry["command"] == "machine-create" {
            assert!(
                entry["input"]["keep"].get("checkpoint").is_none(),
                "machine-create journal must not keep caller checkpoint string: {entry}"
            );
        }
    }
    assert!(
        !ahead.contains(&cp_id),
        "WAL must not carry machine-create's checkpoint string"
    );

    // Run on `m1`: `run-get` and `run-wait` carry `from { checkpoint, head }`.
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": m1,
            "head": BRANCH_HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    let run_id = started["run"]["id"].as_str().unwrap().to_owned();
    let waited = ok(&seeded.host, "run-wait", json!({ "id": run_id })).await;
    assert_eq!(waited["run"]["state"], "passed", "{waited}");
    assert_eq!(
        waited["run"]["from"],
        json!({ "checkpoint": cp_id, "head": CP_HEAD })
    );
    let run_got = ok(&seeded.host, "run-get", json!({ "id": run_id })).await;
    assert_eq!(
        run_got["run"]["from"],
        json!({ "checkpoint": cp_id, "head": CP_HEAD })
    );

    // Destroy `m1`: removes `[work, build, downloads]`, leaves `m2` and the checkpoint intact.
    let destroyed = ok(&seeded.host, "machine-destroy", json!({ "id": m1 })).await;
    assert_eq!(
        destroyed["removed"],
        json!({ "container": true, "volumes": ["work", "build", "downloads"] })
    );
    let listed = seeded.runtime.listed();
    for mount in ["work", "build", "downloads"] {
        assert!(!listed.volumes.contains(&volume_name(&m1, mount)));
        assert!(listed.volumes.contains(&volume_name(&m2, mount)));
    }
    for vol in &cp_vols {
        assert!(
            listed.volumes.contains(vol),
            "checkpoint volume {vol} must survive machine-destroy"
        );
    }
}

#[test]
fn git_mirror_is_ancestor_and_real_git_warm_and_cold_checkouts() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("repo");
    std::fs::create_dir_all(&source).unwrap();
    git(&source, &["init", "--quiet", "--initial-branch=main"]);
    commit(&source, ".gitignore", "node_modules/\ndist/\n.venv/\n");
    let older_base = commit(&source, "a.txt", "a");
    let cp_head = commit(&source, "b.txt", "b");

    // Another unrelated branch whose commits must never reach `work`.
    git(&source, &["switch", "--quiet", "-c", "fix/other"]);
    let other = commit(&source, "other.txt", "secret-from-other-branch");

    // Advance `main` to `base` (descendant of `cp_head`), create branch `head` off `base`,
    // and advance `main` again to `later` (not passed to this run).
    git(&source, &["switch", "--quiet", "main"]);
    let base = commit(&source, "c.txt", "c");
    git(&source, &["switch", "--quiet", "--detach", &base]);
    let head = commit(&source, "d.txt", "branch change");
    git(&source, &["update-ref", "refs/lane/slot", &head]);
    git(&source, &["switch", "--quiet", "main"]);
    let later = commit(&source, "later.txt", "later-on-main");
    git(&source, &["tag", "botcore-v1.0.0", &base]);
    git(&source, &["tag", "botcore-v1.1.0", &head]);

    let mirror = GitMirror::new(
        dir.path().join("mirrors"),
        BTreeMap::from([("repo".to_owned(), source.to_string_lossy().into_owned())]),
        Arc::new(Mutex::new(())),
    );
    // Prepare the bundle for `(head, base)` so the mirror holds `cp_head`, `older_base`, `base`, `head`.
    let bundle = dir.path().join("warm.bundle");
    mirror
        .prepare("repo", &head, &base, "main", &bundle)
        .unwrap();

    // Ancestry checks against real `git`.
    assert!(mirror.is_ancestor("repo", &cp_head, &cp_head).unwrap());
    assert!(mirror.is_ancestor("repo", &cp_head, &base).unwrap());
    assert!(!mirror.is_ancestor("repo", &cp_head, &older_base).unwrap());
    assert!(!mirror.is_ancestor("repo", &other, &base).unwrap());
    assert!(!mirror.is_ancestor("repo", &"f".repeat(40), &base).unwrap());

    // Seed a simulated checkpoint `work` directory at `cp_head`, plus an extra local commit and
    // stash created during the checkpoint build, a dirty tracked file, ignored dependencies/build
    // outputs, and a stray non-ignored untracked file.
    let cp_bundle = dir.path().join("cp.bundle");
    mirror
        .prepare("repo", &cp_head, &cp_head, "main", &cp_bundle)
        .unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    let work_path = work.to_string_lossy().into_owned();
    run_git_commands(checkout_commands(
        &work_path,
        &cp_bundle.to_string_lossy(),
        &cp_head,
        &cp_head,
        "main",
    ));
    assert_eq!(git(&work, &["tag"]), "");
    git(&work, &["tag", "botcore-v9.0.0", &cp_head]);
    let extra_commit = commit(&work, "build-local.txt", "checkpoint-build-commit");
    std::fs::write(work.join("b.txt"), "dirty-from-checkpoint-build").unwrap();
    git(&work, &["stash", "push", "--quiet", "-m", "build-stash"]);
    let stash_commit = git(&work, &["rev-parse", "refs/stash"]);
    // Re-dirty `b.txt` after stash so warm checkout must restore tracked changes, while leaving
    // `a.txt` untouched so its mtime stays preserved.
    std::fs::write(work.join("b.txt"), "dirty-tracked").unwrap();
    let unchanged_mtime = std::fs::metadata(work.join("a.txt"))
        .unwrap()
        .modified()
        .unwrap();
    std::fs::create_dir_all(work.join("node_modules/pkg")).unwrap();
    std::fs::write(work.join("node_modules/pkg/index.js"), "warm-dep").unwrap();
    std::fs::create_dir_all(work.join("dist")).unwrap();
    std::fs::write(work.join("dist/app.js"), "warm-dist").unwrap();
    std::fs::create_dir_all(work.join(".venv/bin")).unwrap();
    std::fs::write(work.join(".venv/bin/python"), "warm-venv").unwrap();
    std::fs::write(work.join("stray.tmp"), "untracked-junk").unwrap();

    // Warm checkout when `cp_head` is a strict ancestor of `base`:
    run_git_commands(warm_checkout_commands(
        &work_path,
        &bundle.to_string_lossy(),
        &cp_head,
        &head,
        &base,
        "main",
    ));
    assert_eq!(git(&work, &["tag"]), "botcore-v1.0.0");
    assert_eq!(git(&work, &["rev-parse", "botcore-v1.0.0"]), base);
    assert_eq!(git(&work, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&work, &["rev-parse", "refs/heads/main"]), base);
    assert_eq!(git(&work, &["rev-parse", "refs/remotes/origin/main"]), base);
    assert_eq!(git(&work, &["status", "--porcelain"]), "");
    assert_eq!(std::fs::read_to_string(work.join("b.txt")).unwrap(), "b");
    assert_eq!(
        std::fs::metadata(work.join("a.txt"))
            .unwrap()
            .modified()
            .unwrap(),
        unchanged_mtime,
        "unchanged tracked file must keep its mtime to preserve incremental builds"
    );
    assert_eq!(
        std::fs::read_to_string(work.join("node_modules/pkg/index.js")).unwrap(),
        "warm-dep"
    );
    assert_eq!(
        std::fs::read_to_string(work.join("dist/app.js")).unwrap(),
        "warm-dist"
    );
    assert_eq!(
        std::fs::read_to_string(work.join(".venv/bin/python")).unwrap(),
        "warm-venv"
    );
    assert!(!work.join("stray.tmp").exists(), "untracked file cleaned");
    assert!(
        !work.join("build-local.txt").exists(),
        "file from extra checkpoint-build commit must be cleaned"
    );
    let held = object_set(&work);
    let reached = reachable_set(&source, &[&head, &base]);
    assert!(
        held.is_subset(&reached),
        "warm checkout must hold no commit beyond head and base: {:?}",
        held.difference(&reached).collect::<Vec<_>>()
    );
    for absent in [&other, &later, &extra_commit, &stash_commit] {
        let status = Command::new("git")
            .arg("-C")
            .arg(&work)
            .args(["cat-file", "-e", absent])
            .status()
            .unwrap();
        assert!(!status.success(), "{absent} must not be in work");
    }

    // Cold fallback when `cp_head` is NOT an ancestor of `older_base`: fresh `work` directory with
    // `checkout_commands` holds `older_base` and does NOT contain `cp_head` or `other` or `later`.
    let cold_bundle = dir.path().join("cold.bundle");
    mirror
        .prepare("repo", &older_base, &older_base, "main", &cold_bundle)
        .unwrap();
    let cold_work = dir.path().join("cold-work");
    std::fs::create_dir_all(&cold_work).unwrap();
    run_git_commands(checkout_commands(
        &cold_work.to_string_lossy(),
        &cold_bundle.to_string_lossy(),
        &older_base,
        &older_base,
        "main",
    ));
    assert_eq!(git(&cold_work, &["tag"]), "");
    assert_eq!(git(&cold_work, &["rev-parse", "HEAD"]), older_base);
    assert_eq!(
        git(&cold_work, &["rev-parse", "refs/heads/main"]),
        older_base
    );
    assert_eq!(
        git(&cold_work, &["rev-parse", "refs/remotes/origin/main"]),
        older_base
    );
    let cold_held = object_set(&cold_work);
    let cold_reached = reachable_set(&source, &[&older_base]);
    assert!(cold_held.is_subset(&cold_reached));
    let has_cp = Command::new("git")
        .arg("-C")
        .arg(&cold_work)
        .args(["cat-file", "-e", &cp_head])
        .status()
        .unwrap();
    assert!(
        !has_cp.success(),
        "cold fallback must not retain unreachable checkpoint commit {cp_head}"
    );
}

#[tokio::test]
async fn first_run_compatible_warm_start_vs_incompatible_cold_fallback_vs_second_run() {
    let seeded = warm_with(|fx| {
        fx["capacity"]["machines"]["max"] = json!(4);
        fx["machines"] = json!([]);
        fx["runs"] = json!([]);
    });
    seeded.started().await;
    seeded.runtime.release_steps();
    seeded.source.commit("example-repo", ALT_BASE);

    let mount_bytes = BTreeMap::from([
        ("work".to_owned(), 12 * GB),
        ("build".to_owned(), 8 * GB),
        ("downloads".to_owned(), 4 * GB),
    ]);
    seed_checkpoint(
        &seeded,
        "c-warm",
        "example-repo",
        PINNED_DIGEST,
        "2030-02-03T09:00:00Z",
        CheckpointState::Ready,
        mount_bytes.clone(),
    );

    // 1. Compatible warm first run (`CP_HEAD` is an ancestor of `base`):
    let m_warm = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/warm",
            "checkpoint": "c-warm",
        }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let specs_before = seeded.runtime.specs().len();
    let r1 = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": m_warm,
            "head": BRANCH_HEAD,
            "steps": [{
                "label": "validate",
                "args": ["pnpm", "verify"],
                "env": { "UV_CACHE_DIR": "/tmp/caller-override" },
                "network": "none",
                "timeoutSeconds": 600,
            }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let r1_done = ok(&seeded.host, "run-wait", json!({ "id": r1 })).await;
    assert_eq!(r1_done["run"]["state"], "passed", "{r1_done}");
    // No container replacement on compatible first warm run.
    assert_eq!(seeded.runtime.specs().len(), specs_before);
    let warm_cmds = seeded.runtime.checkouts(&container_name(&m_warm));
    assert!(
        !warm_cmds.is_empty() && warm_cmds[0].first().map(String::as_str) == Some("rm"),
        "expected warm checkout rebuilding .git in place, got: {warm_cmds:?}"
    );
    assert!(
        warm_cmds
            .iter()
            .any(|cmd| cmd.iter().any(|arg| arg == "read-tree")),
        "expected warm checkout to seed index via read-tree: {warm_cmds:?}"
    );
    // `UV_CACHE_DIR` points into `/loam/downloads/uv` (overriding caller env); `PNPM_STORE_DIR` is not set.
    let host_env = &r1_done["run"]["steps"][0]["hostEnv"];
    assert_eq!(host_env["UV_CACHE_DIR"], "/loam/downloads/uv", "{host_env}");
    assert!(
        host_env.get("PNPM_STORE_DIR").is_none(),
        "PNPM_STORE_DIR stays in /loam/work: {host_env}"
    );
    // All three baselines remain intact after a warm first run.
    assert_eq!(
        seeded
            .records
            .machine(&m_warm)
            .unwrap()
            .unwrap()
            .baseline_bytes,
        mount_bytes
    );

    // 2. Second run on `m_warm` replaces `work` (and container), runs cold `git init`, keeps
    // `build` and `downloads` baselines, and clears `"work"`'s baseline.
    let specs_before_r2 = seeded.runtime.specs().len();
    let cmds_before_r2 = warm_cmds.len();
    let r2 = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": m_warm,
            "head": BRANCH_HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let r2_done = ok(&seeded.host, "run-wait", json!({ "id": r2 })).await;
    assert_eq!(r2_done["run"]["state"], "passed", "{r2_done}");
    assert_eq!(
        seeded.runtime.specs().len(),
        specs_before_r2 + 1,
        "second run replaces container and work"
    );
    let r2_cmds = &seeded.runtime.checkouts(&container_name(&m_warm))[cmds_before_r2..];
    assert!(
        r2_cmds[0].iter().any(|arg| arg == "init"),
        "second run must use cold git init checkout: {r2_cmds:?}"
    );
    let r2_baselines = seeded
        .records
        .machine(&m_warm)
        .unwrap()
        .unwrap()
        .baseline_bytes;
    assert!(!r2_baselines.contains_key("work"), "{r2_baselines:?}");
    assert_eq!(r2_baselines.get("build").copied(), Some(8 * GB));
    assert_eq!(r2_baselines.get("downloads").copied(), Some(4 * GB));

    // 3. Incompatible base on a fresh warm machine (`CP_HEAD` NOT an ancestor of `ALT_BASE`):
    // first run falls back to cold `replace_work` + `git init` and clears `"work"` baseline.
    seeded
        .source
        .set_not_ancestor("example-repo", CP_HEAD, ALT_BASE);
    let m_cold = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/incompatible-base",
            "checkpoint": "c-warm",
        }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let specs_before_cold = seeded.runtime.specs().len();
    let r3 = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": m_cold,
            "head": BRANCH_HEAD,
            "base": ALT_BASE,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let r3_done = ok(&seeded.host, "run-wait", json!({ "id": r3 })).await;
    assert_eq!(r3_done["run"]["state"], "passed", "{r3_done}");
    assert_eq!(
        seeded.runtime.specs().len(),
        specs_before_cold + 1,
        "incompatible base must replace container and work"
    );
    let r3_cmds = seeded.runtime.checkouts(&container_name(&m_cold));
    assert!(
        r3_cmds[0].iter().any(|arg| arg == "init"),
        "cold fallback must run cold git init checkout: {r3_cmds:?}"
    );
    let r3_baselines = seeded
        .records
        .machine(&m_cold)
        .unwrap()
        .unwrap()
        .baseline_bytes;
    assert!(!r3_baselines.contains_key("work"), "{r3_baselines:?}");
    assert_eq!(r3_baselines.get("build").copied(), Some(8 * GB));
    assert_eq!(r3_baselines.get("downloads").copied(), Some(4 * GB));
}

#[tokio::test]
async fn warm_machine_disk_quota_counts_only_own_layer_and_counts_downloads() {
    let seeded = warm_with(|fx| {
        fx["machines"] = json!([]);
        fx["runs"] = json!([]);
    });
    seeded.started().await;
    seeded.runtime.release_steps();

    // A 30 GB checkpoint on a 20 GB `small` machine: the machine's own quota is 20 GB above the
    // checkpoint baseline, not charged for the checkpoint again.
    let mount_bytes = BTreeMap::from([
        ("work".to_owned(), 15 * GB),
        ("build".to_owned(), 10 * GB),
        ("downloads".to_owned(), 5 * GB),
    ]);
    let cp = seed_checkpoint(
        &seeded,
        "c-big",
        "example-repo",
        PINNED_DIGEST,
        "2030-02-03T09:00:00Z",
        CheckpointState::Ready,
        mount_bytes,
    );
    let id = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/quota",
            "size": "small",
            "checkpoint": "c-big",
        }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Even if the checkpoint volumes disappear while the machine runs, its recorded baseline stays
    // stable (no quota spike), and adding 10 GB in `work` (25 GB total, 10 GB own layer <= 20 GB)
    // passes!
    for vol in cp.volumes.values() {
        seeded.runtime.remove_volume(vol, HOST_ID).unwrap();
    }
    seeded.runtime.script(
        &container_name(&id),
        [StepScript {
            writes: Some(10 * GB),
            ..StepScript::default()
        }],
    );
    let r1 = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": BRANCH_HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let r1_done = ok(&seeded.host, "run-wait", json!({ "id": r1 })).await;
    assert_eq!(r1_done["run"]["state"], "passed", "{r1_done}");

    // Growing private `downloads` by 21 GB above its 5 GB baseline (26 GB total, 21 GB own layer >
    // 20 GB quota) triggers `over-limit` (`limit: "disk"`, `fault: "branch"`).
    seeded
        .runtime
        .hold_volume(&volume_name(&id, "downloads"), &id, 26 * GB);
    seeded.runtime.script(
        &container_name(&id),
        [StepScript {
            until_stopped: true,
            ..StepScript::default()
        }],
    );
    let r2 = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": BRANCH_HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let r2_done = ok(&seeded.host, "run-wait", json!({ "id": r2 })).await;
    assert_eq!(r2_done["run"]["state"], "over-limit", "{r2_done}");
    assert_eq!(r2_done["run"]["limit"], "disk", "{r2_done}");
    assert_eq!(r2_done["run"]["fault"], "branch", "{r2_done}");

    // After `r2` replaced `work` (clearing `work`'s 15 GB baseline), reset `downloads` back to its
    // 5 GB baseline and write 21 GB into fresh `work`: now `work` has baseline 0, so 21 GB triggers
    // `over-limit` (`limit: "disk"`, `fault: "branch"`).
    seeded
        .runtime
        .hold_volume(&volume_name(&id, "downloads"), &id, 5 * GB);
    seeded.runtime.script(
        &container_name(&id),
        [StepScript {
            writes: Some(21 * GB),
            until_stopped: true,
            ..StepScript::default()
        }],
    );
    let r3 = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": BRANCH_HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let r3_done = ok(&seeded.host, "run-wait", json!({ "id": r3 })).await;
    assert_eq!(r3_done["run"]["state"], "over-limit", "{r3_done}");
    assert_eq!(r3_done["run"]["limit"], "disk", "{r3_done}");
    assert_eq!(r3_done["run"]["fault"], "branch", "{r3_done}");
}

#[tokio::test]
async fn legacy_shared_downloads_machine_refuses_runs_and_cache_prunes_after_destroy() {
    let seeded = warm_with(|fx| {
        fx["machines"] = json!([{
            "id": "m-legacy",
            "repository": "example-repo",
            "for": "fix/legacy",
            "size": "standard",
            "sharedDownloads": true,
            "createdAt": "2030-02-03T09:00:00Z",
            "expiresAt": "2030-02-03T12:00:00Z",
        }]);
        fx["runs"] = json!([]);
    });
    seeded.started().await;
    let legacy_cache = cache_volume_name("example-repo", HOST_ID);
    assert!(seeded.runtime.listed().volumes.contains(&legacy_cache));

    // Legacy machine shows `downloads` as `access: "shared"`, `work`/`build` as `access: "private"`.
    let got = ok(&seeded.host, "machine-get", json!({ "id": "m-legacy" })).await;
    assert_eq!(
        got["machine"]["mounts"],
        json!([
            { "name": "work", "kind": "work", "access": "private" },
            { "name": "build", "kind": "build", "access": "private" },
            { "name": "downloads", "kind": "cache", "access": "shared" },
        ])
    );

    // `run-start` refuses the legacy shared-mount machine.
    let err = refused(
        &seeded.host,
        "run-start",
        json!({
            "machine": "m-legacy",
            "head": BRANCH_HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY", "{err:?}");
    assert_eq!(err.details.as_ref().unwrap()["reason"], "shared-mount");
    assert_eq!(err.details.as_ref().unwrap()["mount"], "downloads");

    // While `m-legacy` is still active, the shared cache is mounted so `host-prune` leaves it.
    let status_active = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status_active["unlisted"]["volumes"], 0);
    let prune_active = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(prune_active["removed"]["orphans"], 0);
    assert!(seeded.runtime.listed().volumes.contains(&legacy_cache));

    // Destroying `m-legacy` removes only `work` and `build`, leaving the retired shared cache for
    // `host-prune` to reclaim once no active machine mounts it.
    let destroyed = ok(&seeded.host, "machine-destroy", json!({ "id": "m-legacy" })).await;
    assert_eq!(
        destroyed["removed"],
        json!({ "container": true, "volumes": ["work", "build"] })
    );
    assert!(seeded.runtime.listed().volumes.contains(&legacy_cache));
    let status_after = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status_after["unlisted"]["volumes"], 1, "{status_after}");

    // Now `host-prune` removes the retired shared cache volume.
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["orphans"], 1, "{pruned}");
    assert!(!seeded.runtime.listed().volumes.contains(&legacy_cache));
    // Re-planting with `CACHE_LABEL` (what pre-step-4 hosts labelled it) is also pruned.
    seeded
        .runtime
        .hold_volume(&legacy_cache, CACHE_LABEL, 1_000_000);
    let pruned2 = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned2["removed"]["orphans"], 1, "{pruned2}");
    assert!(!seeded.runtime.listed().volumes.contains(&legacy_cache));
}

#[tokio::test]
async fn checkpoint_retention_is_per_repository_and_waits_for_the_last_machine() {
    let seeded = warm_with(|fx| {
        fx["machines"] = json!([]);
        fx["runs"] = json!([]);
        fx["checkpointList"] = json!([]);
        fx["checkpoints"]["keep"] = json!(1);
    });
    seeded.started().await;
    let host = &seeded.host;
    for (id, repo, time) in [
        ("c-old", "example-repo", "2030-02-03T09:00:00Z"),
        ("c-new", "example-repo", "2030-02-03T09:30:00Z"),
        ("c-other", "other-repo", "2030-02-03T08:00:00Z"),
    ] {
        seed_checkpoint(
            &seeded,
            id,
            repo,
            PINNED_DIGEST,
            time,
            CheckpointState::Ready,
            BTreeMap::new(),
        );
    }
    let mut machines = Vec::new();
    for branch in ["fix/a", "fix/b"] {
        let made = ok(
            host,
            "machine-create",
            json!({"repository":"example-repo","for":branch,"checkpoint":"c-old"}),
        )
        .await;
        machines.push(made["machine"]["id"].clone());
    }
    seeded
        .runtime
        .hold_volume(&checkpoint_volumes("c-orphan")["work"], "c-orphan", GB);
    assert_eq!(
        ok(host, "host-status", json!({})).await["unlisted"]["volumes"],
        1
    );
    for (i, id) in machines.iter().enumerate() {
        let result = ok(host, "host-prune", json!({})).await;
        assert_eq!(result["removed"]["orphans"], usize::from(i == 0));
        assert_eq!(result["removed"]["checkpoints"], 0);
        assert!(seeded.records.checkpoint("c-old").unwrap().is_some());
        assert_eq!(seeded.runtime.listed().volumes.len(), 9 + 3 * (2 - i));
        ok(host, "machine-destroy", json!({"id":id})).await;
    }
    for dry in [true, false] {
        let result = ok(host, "host-prune", json!({"dryRun":dry})).await;
        assert_eq!(result["expired"]["checkpoints"], 1);
        assert_eq!(result["freedGb"], if dry { json!(0) } else { Value::Null });
        assert_eq!(result["removed"]["checkpoints"], usize::from(!dry));
        assert_eq!(result["orphansTotal"], 0);
        assert_eq!(seeded.records.checkpoint("c-old").unwrap().is_some(), dry);
        assert_eq!(
            seeded.runtime.listed().volumes.len(),
            if dry { 9 } else { 6 }
        );
    }
    for id in ["c-new", "c-other"] {
        assert!(seeded.records.checkpoint(id).unwrap().is_some());
    }
    assert_eq!(
        ok(host, "host-status", json!({})).await["unlisted"]["volumes"],
        0
    );
}

#[tokio::test]
async fn checkpoint_retention_reaper_leaves_failed_backing_removals_as_orphans() {
    let seeded = warm_with(|fx| {
        fx["checkpointList"] = json!([]);
        fx["checkpoints"]["keep"] = json!(1);
    });
    seeded.started().await;
    for (id, time, state) in [
        ("c-first", "2030-02-03T08:00:00Z", CheckpointState::Ready),
        ("c-last", "2030-02-03T09:00:00Z", CheckpointState::Ready),
        ("c-busy", "2030-02-03T10:00:00Z", CheckpointState::Creating),
    ] {
        seed_checkpoint(
            &seeded,
            id,
            "example-repo",
            PINNED_DIGEST,
            time,
            state,
            BTreeMap::from([("work".to_owned(), GB)]),
        );
    }
    seeded.runtime.fail_removal_of(
        &checkpoint_volumes("c-first")["work"],
        std::time::Duration::ZERO,
    );
    let reaper = loam_os_host::reaper::Reaper::new(seeded.records.clone());
    let result = reaper.prune(&seeded.host).await;
    assert!(result.success, "{result:?}");
    let data = result.data.unwrap();
    assert_eq!(data["expired"]["checkpoints"], 1);
    assert_eq!(data["removed"]["checkpoints"], 1);
    assert_eq!(data["removed"]["orphans"], 0);
    assert!(seeded.records.checkpoint("c-first").unwrap().is_none());
    assert_eq!(
        ok(&seeded.host, "host-status", json!({})).await["unlisted"]["volumes"],
        1
    );
    let next = ok(&seeded.host, "host-prune", json!({"dryRun":true})).await;
    assert_eq!(next["expired"]["checkpoints"], 0);
    assert_eq!(next["orphansTotal"], 1);
}

#[tokio::test]
async fn checkpoint_orphan_retry_cannot_claim_shared_blocks_as_freed() {
    let seeded = warm_with(|_| {});
    seeded.started().await;
    // State after the record was retired but a backing volume survived.
    seeded
        .runtime
        .hold_volume(&checkpoint_volumes("c-gone")["work"], "c-gone", GB);
    let dry = ok(&seeded.host, "host-prune", json!({"dryRun":true})).await;
    assert_eq!(dry["orphansTotal"], 1);
    assert_eq!(dry["orphans"][0]["sizeGb"], Value::Null);
    let retry = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(retry["removed"]["orphans"], 1);
    assert_eq!(retry["removed"]["checkpoints"], 0);
    assert_eq!(retry["freedGb"], Value::Null);
}
