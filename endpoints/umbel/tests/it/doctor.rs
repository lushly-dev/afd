//! The doctor's checks that need no registry, and `skip` for the ones that do
//! (specification sections 2 and 10).
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use umbel::doctor::{self, Check, CheckStatus, Report};
use umbel::workspace::Workspace;

fn fresh() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("ws");
    Workspace::init(&root, None).unwrap();
    (dir, root)
}

fn with_config(text: &str) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("ws");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("umbel.toml"), text).unwrap();
    (dir, root)
}

fn check<'a>(report: &'a Report, id: &str) -> &'a Check {
    report
        .checks
        .iter()
        .find(|check| check.id == id)
        .unwrap_or_else(|| panic!("no check {id}"))
}

fn status(report: &Report, id: &str) -> CheckStatus {
    check(report, id).status
}

fn journal_line(seq: u64, mutation_space: Option<&str>) -> String {
    let metadata = mutation_space.map_or_else(
        || json!({}),
        |space| json!({ "dev.umbel/mutation": true, "dev.umbel/space": space, "dev.umbel/event-version": 5 }),
    );
    json!({
        "seq": seq,
        "timestamp": "2026-11-02T10:15:00.000Z",
        "command": "note-add",
        "input": {},
        "contextDigest": { "hash": "sha256:00", "interface": "agent" },
        "result": { "success": true, "data": {}, "metadata": metadata },
        "durationMs": 1
    })
    .to_string()
}

fn event_line(space: &str, seq: u64, journal_seq: u64) -> String {
    json!({
        "version": 5, "id": format!("{space}:{seq}"), "space": space, "seq": seq,
        "cursor": format!("v2:{space}:{seq}"), "journalSeq": journal_seq, "command": "note-add",
        "timestamp": "2026-11-02T10:15:00.000Z", "record": null, "provenance": {}
    })
    .to_string()
}

fn write_journal(root: &Path, lines: &[String]) {
    fs::write(
        root.join("state/journal.jsonl"),
        lines.iter().map(|l| format!("{l}\n")).collect::<String>(),
    )
    .unwrap();
}

fn write_events(root: &Path, space: &str, text: &str) {
    let dir = root.join("state/spaces").join(space);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("events.jsonl"), text).unwrap();
}

#[test]
fn a_fresh_workspace_is_healthy_with_seventeen_skipped_checks() {
    let (_dir, root) = fresh();
    let report = doctor::run(&root);
    assert!(report.healthy());
    let ids: Vec<_> = report.checks.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "workspace.found",
            "config.parse",
            "config.keys",
            "spaces.valid",
            "collections.roots",
            "stores.version",
            "stores.access",
            "stores.lag",
            "stores.memory",
            "stores.memory_keys",
            "stores.memory_modes",
            "stores.memory_backup",
            "stores.principals",
            "stores.sweep",
            "stores.capture",
            "stores.memory_erase",
            "records.declared",
            "records.standing",
            "records.meaning",
            "records.own",
            "records.size",
            "records.quota",
            "state.writable",
            "state.lock",
            "keys.present",
            "journal.readable",
            "events.consistent",
            "http.config",
            "person.local",
            "mcp.surface",
            "cli.verbs",
            "plugins.config",
            "plugins.sources",
            "plugins.grants",
            "plugins.packs",
            "plugins.skills",
            "plugins.loaded",
            "plugins.first_class",
            "plugins.pipelines",
            "plugins.pack_checks",
            "plugins.config_checks"
        ]
    );
    for check in &report.checks {
        let sealed_only = [
            "stores.version",
            "stores.access",
            "stores.lag",
            "stores.memory",
            "stores.memory_keys",
            "stores.memory_modes",
            "stores.memory_backup",
            "stores.principals",
            "stores.sweep",
            "stores.capture",
            "stores.memory_erase",
            "records.declared",
            "records.standing",
            "records.meaning",
            "records.own",
            "records.size",
            "records.quota",
            "mcp.surface",
            "cli.verbs",
            "plugins.loaded",
            "plugins.first_class",
            "plugins.pipelines",
            "plugins.pack_checks",
            "plugins.config_checks",
        ];
        let expected = if sealed_only.contains(&check.id.as_str()) {
            CheckStatus::Skip
        } else {
            CheckStatus::Pass
        };
        assert_eq!(check.status, expected, "{}: {}", check.id, check.message);
    }
    assert_eq!(
        check(&report, "mcp.surface").message,
        "Needs a sealed host; run umbel workspace doctor on a workspace that opens."
    );
    assert!(
        report
            .checks
            .iter()
            .all(|c| c.suggestion.is_none() || c.status != CheckStatus::Pass)
    );

    let data = report.data();
    assert_eq!(data["healthy"], true);
    assert_eq!(data["foundBy"], "flag");
    assert_eq!(data["workspace"], root.display().to_string());
    let result = report.into_result();
    assert!(result.success);
    assert!(result.warnings.is_none());
}

#[test]
fn workspace_found_fails_without_a_workspace_and_reports_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let report = doctor::run(dir.path());
    assert!(!report.healthy());
    assert_eq!(report.checks.len(), 1);
    assert_eq!(status(&report, "workspace.found"), CheckStatus::Fail);
    assert!(
        check(&report, "workspace.found")
            .suggestion
            .as_deref()
            .unwrap()
            .contains("umbel init")
    );
    assert_eq!(report.data()["workspace"], Value::Null);
}

#[test]
fn a_workspace_whose_umbel_toml_does_not_parse_is_still_reported() {
    let (_dir, root) = with_config("config_version = [\n");
    let report = doctor::run(&root);
    assert!(!report.healthy());
    assert_eq!(status(&report, "workspace.found"), CheckStatus::Pass);
    assert_eq!(status(&report, "config.parse"), CheckStatus::Fail);
    for id in [
        "config.keys",
        "spaces.valid",
        "http.config",
        "plugins.config",
        "plugins.sources",
        "plugins.grants",
        "plugins.packs",
        "plugins.skills",
    ] {
        assert_eq!(status(&report, id), CheckStatus::Skip, "{id}");
    }
    // The checks that need no configuration still run.
    assert_eq!(status(&report, "state.writable"), CheckStatus::Pass);
    assert_eq!(status(&report, "journal.readable"), CheckStatus::Pass);
}

#[test]
fn config_parse_fails_for_another_version_and_names_the_supported_one() {
    let (_dir, root) = with_config("config_version = 11\n");
    let report = doctor::run(&root);
    let parse = check(&report, "config.parse");
    assert_eq!(parse.status, CheckStatus::Fail);
    assert!(parse.message.contains("version 10"), "{}", parse.message);
    assert!(parse.suggestion.is_some());
    // A retired version names the migrator (D259).
    let (_dir, root) = with_config("config_version = 9\n");
    let report = doctor::run(&root);
    let parse = check(&report, "config.parse");
    assert_eq!(parse.status, CheckStatus::Fail);
    assert!(
        parse
            .suggestion
            .as_deref()
            .is_some_and(|s| s.contains("umbel workspace migrate backup=<dir>")),
        "{parse:?}"
    );
}

#[test]
fn a_workspace_that_will_not_open_is_never_reported_healthy() {
    for text in [
        "config_version = 10\n[journal]\nlock_timeout_ms = 5\n",
        "config_version = 10\n[mcp]\nconfirmations = \"x\"\n",
        "config_version = 10\n[log]\nlevel = \"loud\"\n",
        "config_version = 10\n[principal]\nlocal_id = \"\"\n",
        "config_version = 10\nprofile = \"solo\"\n",
        "config_version = 10\n[http]\nbind = \"0.0.0.0:1\"\n",
        "config_version = 10\n[http]\npath = \"/health\"\n",
        "config_version = 10\n[http]\nallowed_hosts = [\"*\"]\n",
        "config_version = 10\n[http]\nallowed_origins = [\"null\"]\n",
        "config_version = 10\ndefault_space = \"x\"\n",
        "config_version = 10\n[spaces.Bad]\n",
        "config_version = 10\n[plugins]\nenabled = [\"x\", \"x\"]\n",
        "config_version = 10\nbogus = true\n",
        // A retired version, which the host does not open (D259).
        "config_version = 1\n",
    ] {
        let (_dir, root) = with_config(text);
        assert!(!doctor::run(&root).healthy(), "{text}");
        assert!(Workspace::open(&root).is_err(), "{text}");
    }

    // Store-held collection whose root overlaps another space's collection root, with both
    // directories present so `collections.roots` passes.
    let (_dir, root) = with_config(
        "config_version = 10\ndefault_space = \"alpha\"\n\
         [spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"store\"\n\
         [spaces.beta.collections.all]\nroot = \"content\"\n",
    );
    fs::create_dir_all(root.join("content/guides")).unwrap();
    assert!(Workspace::open(&root).is_err());
    let report = doctor::run(&root);
    assert!(!report.healthy(), "store-held overlap must be unhealthy");
    assert_eq!(status(&report, "config.parse"), CheckStatus::Fail);

    // Two collections in one space whose directories overlap through a symbolic link.
    #[cfg(unix)]
    {
        let (_dir, root) = with_config(
            "config_version = 10\n\
             [spaces.main.collections.a]\nroot = \"spaces/a\"\n\
             [spaces.main.collections.b]\nroot = \"spaces/b\"\n",
        );
        fs::create_dir_all(root.join("spaces/a")).unwrap();
        std::os::unix::fs::symlink(root.join("spaces/a"), root.join("spaces/b")).unwrap();
        assert!(Workspace::open(&root).is_err());
        let report = doctor::run(&root);
        assert!(!report.healthy(), "symlink root overlap must be unhealthy");
        assert_eq!(status(&report, "config.parse"), CheckStatus::Fail);
    }
}

#[test]
fn invalid_call_limits_make_the_workspace_unhealthy() {
    for text in [
        "config_version = 10\n[limits]\ncompiled_calls = 0\n",
        "config_version = 10\n[store]\nmax_connections = 0\n",
    ] {
        let (_dir, root) = with_config(text);
        assert!(Workspace::open(&root).is_err(), "{text}");
        let report = doctor::run(&root);
        assert!(!report.healthy(), "{text}");
        assert_eq!(status(&report, "config.parse"), CheckStatus::Fail, "{text}");
    }
}

#[test]
fn config_keys_fails_on_unknown_and_warns_on_reserved() {
    let (_dir, root) = with_config("config_version = 10\nbogus = 1\n[http]\nnope = 2\n");
    let report = doctor::run(&root);
    let keys = check(&report, "config.keys");
    assert_eq!(keys.status, CheckStatus::Fail);
    assert!(keys.message.contains("bogus") && keys.message.contains("http.nope"));

    // `spaces.<id>.backend`, reserved until version 9, is read at version 10.
    let (_dir, root) = with_config(
        "config_version = 10\n[events]\nretention = \"forever\"\n[spaces.main]\nbackend = \"embedded\"\n",
    );
    let report = doctor::run(&root);
    let keys = check(&report, "config.keys");
    assert_eq!(keys.status, CheckStatus::Warn);
    assert!(
        keys.message.contains("events.retention") && !keys.message.contains("spaces.main.backend"),
        "{}",
        keys.message
    );
    assert!(report.healthy());
    let result = report.into_result();
    assert!(result.success);
    let warnings = result.warnings.unwrap();
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, "DOCTOR_CONFIG_KEYS");
}

#[test]
fn spaces_valid_fails_on_a_bad_id_or_an_undeclared_default() {
    for text in [
        "config_version = 10\n[spaces.Bad]\n",
        "config_version = 10\ndefault_space = \"x\"\n",
        "config_version = 10\n[spaces.a]\n[spaces.b]\n",
    ] {
        let (_dir, root) = with_config(text);
        let report = doctor::run(&root);
        assert_eq!(status(&report, "spaces.valid"), CheckStatus::Fail, "{text}");
    }
}

#[test]
fn state_writable_fails_when_state_is_not_a_directory_and_passes_when_it_can_be_created() {
    let (_dir, root) = with_config("config_version = 10\n");
    assert_eq!(
        status(&doctor::run(&root), "state.writable"),
        CheckStatus::Pass
    );
    assert_eq!(
        status(&doctor::run(&root), "state.lock"),
        CheckStatus::Pass,
        "no state/ yet"
    );
    assert!(
        !root.join("state").exists(),
        "the doctor creates nothing under state/ when it is missing"
    );

    fs::write(root.join("state"), "a file").unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "state.writable"), CheckStatus::Fail);
    assert!(
        check(&report, "state.writable")
            .suggestion
            .as_deref()
            .unwrap()
            .starts_with("Make ")
    );
}

#[test]
fn state_lock_warns_after_a_second_and_fails_after_the_timeout() {
    let (_dir, root) = fresh();
    let workspace = Workspace::open(&root).unwrap();

    // Leave room for slow startup and a wait over one second, well inside
    // the ten-second lock timeout.
    let held = workspace.lock().unwrap();
    let release = thread::spawn(move || {
        thread::sleep(Duration::from_secs(5));
        drop(held);
    });
    let report = doctor::run(&root);
    release.join().unwrap();
    assert_eq!(status(&report, "state.lock"), CheckStatus::Warn);
    assert!(report.healthy());

    fs::write(
        root.join("umbel.toml"),
        "config_version = 10\n[journal]\nlock_timeout_ms = 100\n",
    )
    .unwrap();
    let held = workspace.lock().unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "state.lock"), CheckStatus::Fail);
    assert!(
        check(&report, "state.lock")
            .suggestion
            .as_deref()
            .unwrap()
            .contains("more than")
    );
    drop(held);
    assert_eq!(status(&doctor::run(&root), "state.lock"), CheckStatus::Pass);
}

#[test]
fn keys_present_passes_warns_and_fails() {
    let (_dir, root) = fresh();
    let keys_dir = root.join("state").join("keys");
    let approval = keys_dir.join("approval.key");

    // A missing key that can be created passes.
    fs::remove_file(&approval).unwrap();
    assert_eq!(
        status(&doctor::run(&root), "keys.present"),
        CheckStatus::Pass
    );
    Workspace::open(&root).unwrap();

    // A short key fails and the suggestion says to delete it.
    fs::write(&approval, [1u8; 31]).unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "keys.present"), CheckStatus::Fail);
    let approval_check = check(&report, "keys.present");
    assert!(approval_check.message.contains("approval.key"));
    assert_eq!(
        approval_check.suggestion.as_deref(),
        Some(format!(
            "Delete {}; the next open creates a new key.",
            approval.display()
        ))
        .as_deref()
    );
    fs::remove_file(&approval).unwrap();
    Workspace::open(&root).unwrap();

    // A malformed token fails with a file-specific suggestion, redacted output and unchanged
    // bytes; a good one passes without leaking its contents.
    let token = keys_dir.join("http.token");
    let bad_token = "SECRET-NOT-HEX";
    write_owner_only(&token, bad_token.as_bytes());
    let report = doctor::run(&root);
    assert_eq!(status(&report, "keys.present"), CheckStatus::Fail);
    let token_check = check(&report, "keys.present");
    assert!(token_check.message.contains("http.token"));
    assert_eq!(
        token_check.suggestion.as_deref(),
        Some(format!(
            "Delete {}; the next open creates a new key.",
            token.display()
        ))
        .as_deref()
    );
    let bad_token_data = report.data().to_string();
    let bad_token_result = serde_json::to_string(&report.into_result()).unwrap();
    assert!(
        !bad_token_data.contains(bad_token) && !bad_token_result.contains(bad_token),
        "doctor output must not leak malformed http.token bytes"
    );
    assert_eq!(fs::read(&token).unwrap(), bad_token.as_bytes());
    fs::remove_file(&token).unwrap();
    let valid_token = Workspace::open(&root).unwrap().http_token().unwrap();
    let valid_token_report = doctor::run(&root);
    assert_eq!(
        status(&valid_token_report, "keys.present"),
        CheckStatus::Pass
    );
    let valid_token_data = valid_token_report.data().to_string();
    let valid_token_result = serde_json::to_string(&valid_token_report.into_result()).unwrap();
    assert!(
        !valid_token_data.contains(&valid_token) && !valid_token_result.contains(&valid_token),
        "doctor output must not leak valid http.token bytes"
    );
    assert_eq!(fs::read_to_string(&token).unwrap(), valid_token);

    // A missing key that cannot be created fails.
    fs::remove_file(&approval).unwrap();
    fs::remove_file(&token).unwrap();
    fs::remove_file(keys_dir.join("confirmation.key")).unwrap();
    fs::remove_dir(&keys_dir).unwrap();
    fs::write(&keys_dir, "a file").unwrap();
    assert_eq!(
        status(&doctor::run(&root), "keys.present"),
        CheckStatus::Fail
    );
}

fn write_owner_only(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    #[cfg(windows)]
    umbel_windows::security::restrict_to_owner_only(path).unwrap();
}

#[test]
fn keys_present_fails_on_unreadable_optional_keys_without_creating_or_leaking() {
    let (_dir, root) = fresh();
    let keys_dir = root.join("state").join("keys");
    let optional_keys = ["cursor.key", "limits.key", "person.key", "relay.key"];
    let token_path = keys_dir.join("http.token");

    // Baseline: absent optional keys and http.token pass and are never created by doctor.
    let report = doctor::run(&root);
    assert_eq!(status(&report, "keys.present"), CheckStatus::Pass);
    assert!(report.healthy());
    for name in optional_keys {
        assert!(
            !keys_dir.join(name).exists(),
            "doctor must not create absent {name}"
        );
    }
    assert!(
        !token_path.exists(),
        "doctor must not create absent http.token"
    );

    // Every optional raw key format fails when truncated (even with normal owner-only
    // permissions), names the file in both message and suggestion, keeps output redacted, leaves
    // the file unmodified, and passes with a valid 32+-byte control key.
    for name in optional_keys {
        let path = keys_dir.join(name);
        let truncated_secret = format!("SECRET-TRUNC-{name}");
        assert!(truncated_secret.len() < 32);
        write_owner_only(&path, truncated_secret.as_bytes());

        let report = doctor::run(&root);
        let found = check(&report, "keys.present");
        assert_eq!(found.status, CheckStatus::Fail, "{name}: {found:?}");
        assert!(!report.healthy(), "{name}");
        assert!(found.message.contains(name), "{name}: {found:?}");
        assert_eq!(
            found.suggestion.as_deref(),
            Some(format!(
                "Delete {}; the next open creates a new key.",
                path.display()
            ))
            .as_deref(),
            "{name}: {found:?}"
        );
        let serialized_data = report.data().to_string();
        let serialized_result = serde_json::to_string(&report.into_result()).unwrap();
        assert!(
            !serialized_data.contains(&truncated_secret)
                && !serialized_result.contains(&truncated_secret),
            "doctor output must not leak broken {name} bytes"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            truncated_secret.as_bytes(),
            "doctor must not modify broken {name}"
        );
        for other in optional_keys.iter().copied().filter(|other| *other != name) {
            assert!(
                !keys_dir.join(other).exists(),
                "doctor must not create absent {other} while checking {name}"
            );
        }

        // Valid 32+-byte control passes without modifying or leaking key material.
        let valid_secret = format!("VALID-SECRET-KEY-0123456789abcde-{name}");
        write_owner_only(&path, valid_secret.as_bytes());
        let valid_report = doctor::run(&root);
        assert_eq!(
            status(&valid_report, "keys.present"),
            CheckStatus::Pass,
            "{name}: {:?}",
            check(&valid_report, "keys.present")
        );
        assert!(valid_report.healthy(), "{name}");
        let valid_data = valid_report.data().to_string();
        let valid_result = serde_json::to_string(&valid_report.into_result()).unwrap();
        assert!(
            !valid_data.contains(&valid_secret) && !valid_result.contains(&valid_secret),
            "doctor output must not leak valid {name} bytes"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            valid_secret.as_bytes(),
            "doctor must not modify valid {name}"
        );
        fs::remove_file(&path).unwrap();
    }

    // Unreadable (chmod 000) key file fails rather than passing on Unix, and suggests fixing
    // readability instead of only telling the operator to delete a potentially valid key.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let cursor = keys_dir.join("cursor.key");
        let valid_secret = b"VALID-UNREADABLE-CURSOR-KEY-1234";
        write_owner_only(&cursor, valid_secret);
        fs::set_permissions(&cursor, fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable = fs::read(&cursor)
            .err()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
        if unreadable {
            let report = doctor::run(&root);
            let found = check(&report, "keys.present");
            assert_eq!(found.status, CheckStatus::Fail, "{found:?}");
            assert!(found.message.contains("cursor.key"), "{found:?}");
            assert_eq!(
                found.suggestion.as_deref(),
                Some(format!(
                    "Make {} readable by this user, or delete it so the next open creates a new key.",
                    cursor.display()
                ))
                .as_deref(),
                "{found:?}"
            );
            let serialized = report.data().to_string();
            assert!(!serialized.contains("VALID-UNREADABLE-CURSOR-KEY-1234"));
        }
        let _ = fs::set_permissions(&cursor, fs::Permissions::from_mode(0o600));
        let _ = fs::remove_file(&cursor);
    }
}

#[cfg(unix)]
#[test]
fn keys_present_warns_on_wider_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let (_dir, root) = fresh();
    let key = root.join("state/keys/confirmation.key");
    fs::set_permissions(&key, fs::Permissions::from_mode(0o644)).unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "keys.present"), CheckStatus::Warn);
    assert!(report.healthy());
    assert!(
        check(&report, "keys.present")
            .message
            .contains("confirmation.key")
    );
    fs::set_permissions(&key, fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(
        status(&doctor::run(&root), "keys.present"),
        CheckStatus::Pass
    );
}

#[cfg(windows)]
#[test]
fn keys_present_warns_on_wider_acl_and_passes_for_narrowed_keys() {
    // Even under a parent directory readable by BUILTIN\Users, newly created keys and tokens get
    // a protected owner-only ACL and pass `keys.present`.
    let dir = tempfile::tempdir().unwrap();
    let grant_parent = std::process::Command::new("icacls")
        .arg(dir.path())
        .args(["/grant", "*S-1-5-32-545:(OI)(CI)(RX)"])
        .output()
        .unwrap();
    assert!(grant_parent.status.success(), "{grant_parent:?}");
    let root = dir.path().join("ws");
    Workspace::init(&root, None).unwrap();
    Workspace::open(&root).unwrap().http_token().unwrap();
    assert_eq!(
        status(&doctor::run(&root), "keys.present"),
        CheckStatus::Pass
    );

    let key = root.join("state/keys/confirmation.key");
    let grant_key = std::process::Command::new("icacls")
        .arg(&key)
        .args(["/grant", "*S-1-5-32-545:(R)"])
        .output()
        .unwrap();
    assert!(grant_key.status.success(), "{grant_key:?}");
    let report = doctor::run(&root);
    let found = check(&report, "keys.present");
    assert_eq!(found.status, CheckStatus::Warn, "{found:?}");
    assert!(report.healthy());
    assert!(found.message.contains("confirmation.key"), "{found:?}");
    assert!(
        found
            .suggestion
            .as_deref()
            .is_some_and(|s| s.contains("icacls")),
        "{found:?}"
    );

    umbel_windows::security::restrict_to_owner_only(&key).unwrap();
    assert_eq!(
        status(&doctor::run(&root), "keys.present"),
        CheckStatus::Pass
    );
}

#[test]
fn journal_readable_reports_entries_a_torn_tail_and_a_bad_line() {
    let (_dir, root) = fresh();
    assert_eq!(
        status(&doctor::run(&root), "journal.readable"),
        CheckStatus::Pass
    );

    write_journal(&root, &[journal_line(1, None), journal_line(2, None)]);
    let report = doctor::run(&root);
    let journal = check(&report, "journal.readable");
    assert_eq!(journal.status, CheckStatus::Pass);
    assert!(
        journal.message.contains("2 entries") && journal.message.contains("last seq 2"),
        "{}",
        journal.message
    );

    let mut torn = fs::read_to_string(root.join("state/journal.jsonl")).unwrap();
    torn.push_str("{\"seq\":3,\"time");
    fs::write(root.join("state/journal.jsonl"), &torn).unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "journal.readable"), CheckStatus::Warn);
    assert!(report.healthy());

    let broken = format!(
        "{}\nnot json\n{}\n",
        journal_line(1, None),
        journal_line(3, None)
    );
    fs::write(root.join("state/journal.jsonl"), broken).unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "journal.readable"), CheckStatus::Fail);
    assert!(
        check(&report, "journal.readable")
            .message
            .contains("line 2")
    );

    // A complete last line that is not an entry is a failure, not a torn tail.
    fs::write(
        root.join("state/journal.jsonl"),
        format!("{}\nnot json\n", journal_line(1, None)),
    )
    .unwrap();
    assert_eq!(
        status(&doctor::run(&root), "journal.readable"),
        CheckStatus::Fail
    );
}

#[test]
fn events_consistent_passes_when_the_streams_hold_every_mutation() {
    let (_dir, root) = fresh();
    write_journal(
        &root,
        &[
            journal_line(1, Some("main")),
            journal_line(2, None),
            journal_line(3, Some("main")),
        ],
    );
    write_events(
        &root,
        "main",
        &format!(
            "{}\n{}\n",
            event_line("main", 1, 1),
            event_line("main", 2, 3)
        ),
    );
    let report = doctor::run(&root);
    assert_eq!(
        status(&report, "events.consistent"),
        CheckStatus::Pass,
        "{}",
        check(&report, "events.consistent").message
    );
}

/// A journal entry or stream line of an event version this host no longer reads (D259) fails
/// the check, and only the migrator answers it: a rebuild would refuse it again.
#[test]
fn events_consistent_fails_on_a_retired_event_version_naming_the_migrator() {
    let (_dir, root) = fresh();
    let mut old_entry: serde_json::Value =
        serde_json::from_str(&journal_line(1, Some("main"))).unwrap();
    old_entry["result"]["metadata"]
        .as_object_mut()
        .unwrap()
        .remove("dev.umbel/event-version");
    let mut old_line: serde_json::Value = serde_json::from_str(&event_line("main", 1, 1)).unwrap();
    old_line["version"] = json!(4);
    write_journal(
        &root,
        &[old_entry.to_string(), journal_line(2, Some("main"))],
    );
    write_events(
        &root,
        "main",
        &format!("{old_line}\n{}\n", event_line("main", 2, 2)),
    );
    let report = doctor::run(&root);
    let events = check(&report, "events.consistent");
    assert_eq!(events.status, CheckStatus::Fail, "{}", events.message);
    assert!(
        events.message.contains("1 journal mutation(s)"),
        "{}",
        events.message
    );
    assert!(
        events
            .message
            .contains("1 line(s) of state/spaces/main/events.jsonl"),
        "{}",
        events.message
    );
    let suggestion = events.suggestion.as_deref().unwrap_or_default();
    assert!(
        suggestion.contains("umbel workspace migrate"),
        "{suggestion}"
    );
}

#[test]
fn events_consistent_warns_when_behind_or_marked_and_suggests_a_rebuild() {
    let (_dir, root) = fresh();
    write_journal(
        &root,
        &[journal_line(1, Some("main")), journal_line(2, Some("main"))],
    );
    write_events(&root, "main", &format!("{}\n", event_line("main", 1, 1)));
    let report = doctor::run(&root);
    let events = check(&report, "events.consistent");
    assert_eq!(events.status, CheckStatus::Warn);
    assert!(events.message.contains("no event"));
    assert!(
        events
            .suggestion
            .as_deref()
            .unwrap()
            .contains("umbel event rebuild")
    );
    assert!(report.healthy());

    write_events(
        &root,
        "main",
        &format!(
            "{}\n{}\n",
            event_line("main", 1, 1),
            event_line("main", 2, 2)
        ),
    );
    assert_eq!(
        status(&doctor::run(&root), "events.consistent"),
        CheckStatus::Pass
    );
    fs::write(root.join("state/projection.pending"), "").unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "events.consistent"), CheckStatus::Warn);
    assert!(
        check(&report, "events.consistent")
            .message
            .contains("projection.pending")
    );
}

#[test]
fn events_consistent_fails_on_disorder_and_unparsable_lines_and_warns_on_a_torn_tail() {
    let (_dir, root) = fresh();
    for (name, text) in [
        (
            "a seq gap",
            format!(
                "{}\n{}\n",
                event_line("main", 1, 1),
                event_line("main", 3, 2)
            ),
        ),
        (
            "a stream not starting at 1",
            format!("{}\n", event_line("main", 2, 1)),
        ),
        (
            "journalSeq going back",
            format!(
                "{}\n{}\n",
                event_line("main", 1, 5),
                event_line("main", 2, 4)
            ),
        ),
        (
            "journalSeq repeating",
            format!(
                "{}\n{}\n",
                event_line("main", 1, 5),
                event_line("main", 2, 5)
            ),
        ),
        (
            "an unparsable middle line",
            format!(
                "{}\nnope\n{}\n",
                event_line("main", 1, 1),
                event_line("main", 2, 2)
            ),
        ),
    ] {
        write_events(&root, "main", &text);
        let report = doctor::run(&root);
        assert_eq!(
            status(&report, "events.consistent"),
            CheckStatus::Fail,
            "{name}"
        );
        assert!(!report.healthy(), "{name}");
    }
    write_events(
        &root,
        "main",
        &format!("{}\n{{\"seq\":2,\"jour", event_line("main", 1, 1)),
    );
    let report = doctor::run(&root);
    assert_eq!(status(&report, "events.consistent"), CheckStatus::Warn);
    assert!(report.healthy());
}

#[test]
fn events_are_found_by_directory_when_the_configuration_is_unreadable() {
    let (_dir, root) = fresh();
    write_events(&root, "main", &format!("{}\n", event_line("main", 2, 1)));
    fs::write(root.join("umbel.toml"), "config_version = [\n").unwrap();
    let report = doctor::run(&root);
    assert_eq!(status(&report, "events.consistent"), CheckStatus::Fail);
}

#[test]
fn http_config_and_plugins_config_fail_on_their_rules() {
    let (_dir, root) = with_config(
        "config_version = 10\n[http]\nbind = \"0.0.0.0:1\"\n[plugins]\nenabled = [\"x\", \"x\"]\n",
    );
    let report = doctor::run(&root);
    assert_eq!(status(&report, "http.config"), CheckStatus::Fail);
    assert_eq!(status(&report, "plugins.config"), CheckStatus::Fail);
    assert!(
        check(&report, "plugins.config")
            .message
            .contains("plugins.enabled"),
        "{}",
        check(&report, "plugins.config").message
    );
    // Each of these rules is reported by its own check, so config.parse stays a pass.
    assert_eq!(status(&report, "config.parse"), CheckStatus::Pass);
}

#[test]
fn an_unhealthy_report_is_the_failure_workspace_unhealthy_with_the_report_as_details() {
    let (_dir, root) = with_config(
        "config_version = 10\n[http]\npath = \"/health\"\n[plugins]\nenabled = [\"x\"]\n",
    );
    let report = doctor::run(&root);
    let first = report
        .checks
        .iter()
        .find(|c| c.status == CheckStatus::Fail)
        .unwrap()
        .clone();
    let data = report.data();
    let result = report.into_result();
    assert!(!result.success);
    let error = result.error.unwrap();
    assert_eq!(error.code, "WORKSPACE_UNHEALTHY");
    assert_eq!(error.suggestion, first.suggestion);
    let details = error.details.unwrap();
    assert_eq!(details["healthy"], false);
    assert_eq!(details["checks"], data["checks"]);
    assert_eq!(details["workspace"], data["workspace"]);
}

#[test]
fn a_skip_never_makes_the_workspace_unhealthy_and_a_warning_never_either() {
    let report = Report {
        workspace: None,
        found_by: None,
        checks: vec![
            Check::skip_sealed("mcp.surface"),
            Check::warn("state.lock", "slow", "wait"),
        ],
    };
    assert!(report.healthy());
    let result = report.into_result();
    assert!(result.success);
    assert_eq!(result.warnings.unwrap()[0].code, "DOCTOR_STATE_LOCK");
}

/// The CLI runs the doctor on its runtime thread when a host does not seal: the journal and the
/// streams are still read, not refused as a call from an async task.
#[tokio::test]
async fn the_journal_and_streams_are_read_when_the_doctor_runs_on_a_runtime_thread() {
    let (_dir, root) = fresh();
    write_journal(&root, &[journal_line(1, None), journal_line(2, None)]);
    let report = doctor::run(&root);
    let journal = check(&report, "journal.readable");
    assert_eq!(journal.status, CheckStatus::Pass, "{}", journal.message);
    assert!(journal.message.contains("2 entries"), "{}", journal.message);
    let events = check(&report, "events.consistent");
    assert_eq!(events.status, CheckStatus::Pass, "{}", events.message);
}
