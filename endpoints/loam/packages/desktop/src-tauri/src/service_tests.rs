use super::*;
use crate::engine_run::pump_rotated_stderr;

#[test]
fn p5_s9_4_macos_launchd_plist_matches_schema_and_escapes_xml() {
    let plist = render_launchd_plist(
        "mail-a1b2c3d4",
        Path::new(
            "/Users/a&b/Library/Application Support/dev.lushly.loam/plugins/mail/abc/engines/darwin-arm64/loam-mail",
        ),
        17401,
        Path::new("/Users/a&b/logs/plugin-mail.stderr.log"),
        Some("/Users/a&b"),
        Some("/private/tmp"),
        Some("en_US.UTF-8"),
    );
    assert!(plist.contains("<string>dev.lushly.loam.plugin.mail-a1b2c3d4</string>"));
    assert!(plist.contains("<string>/usr/bin/env</string>"));
    assert!(plist.contains("<string>-i</string>"));
    assert!(plist.contains("<string>PATH=/usr/bin:/bin</string>"));
    assert!(plist.contains("<string>serve</string>"));
    assert!(plist.contains("<string>--port</string>"));
    assert!(plist.contains("<string>17401</string>"));
    assert!(plist.contains("<key>RunAtLoad</key>\n    <true/>"));
    assert!(plist.contains("<key>SuccessfulExit</key>\n        <false/>"));
    assert!(plist.contains("<key>ThrottleInterval</key>\n    <integer>10</integer>"));
    assert!(plist.contains("<string>Background</string>"));
    assert!(plist.contains("<string>/dev/null</string>"));
    assert!(plist.contains("<key>PATH</key>\n        <string>/usr/bin:/bin</string>"));
    assert!(plist.contains("a&amp;b"));
    assert!(!plist.contains("BETTER_AUTH"));
}

#[test]
fn p5_s9_4_windows_run_value_strips_verbatim_prefix_and_enforces_260_char_cap() {
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\C:\Program Files\Loam\loam-desktop.exe")),
        PathBuf::from(r"C:\Program Files\Loam\loam-desktop.exe")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\loam-desktop.exe")),
        PathBuf::from(r"\\server\share\loam-desktop.exe")
    );

    let default_val = format_windows_run_value(
        Path::new(r"\\?\C:\Program Files\Loam\loam-desktop.exe"),
        "mail",
        None,
    )
    .unwrap();
    assert_eq!(
        default_val,
        r#""C:\Program Files\Loam\loam-desktop.exe" engine-run mail"#
    );

    let scoped_val = format_windows_run_value(
        Path::new(r"\\?\C:\Loam\loam-desktop.exe"),
        "mail",
        Some(Path::new(r"\\?\C:\Users\alice\loam-p2")),
    )
    .unwrap();
    assert_eq!(
        scoped_val,
        r#""C:\Loam\loam-desktop.exe" engine-run mail --data-dir "C:\Users\alice\loam-p2""#
    );

    let too_long_exe = PathBuf::from(format!(r"C:\{}\loam-desktop.exe", "a".repeat(250)));
    let err = format_windows_run_value(&too_long_exe, "mail", None).unwrap_err();
    assert_eq!(err.code, PLUGIN_SERVICE_FAILED);
}

#[test]
fn p5_s9_4_linux_systemd_unit_and_xdg_desktop_match_exact_rules() {
    let unit = render_systemd_unit(
        "Mail\nInjected",
        Path::new(
            "/home/alice/.local/share/dev.lushly.loam/plugins/mail/abc/engines/linux-x64/loam-mail",
        ),
        17402,
        &[
            ("HOME", Some("/home/alice")),
            ("XDG_DATA_HOME", None),
            ("XDG_CONFIG_HOME", Some("")),
            ("XDG_RUNTIME_DIR", Some("/run/user/1000/$literal")),
            ("TMPDIR", None),
            ("LANG", Some("C.UTF-8")),
        ],
    );
    assert!(unit.contains("Description=Loam plugin engine (MailInjected)"));
    assert!(unit.contains("ExecStart=/usr/bin/env -i"));
    assert!(unit.contains("\"HOME=/home/alice\""));
    assert!(unit.contains("\"XDG_RUNTIME_DIR=/run/user/1000/$$literal\""));
    assert!(unit.contains("PATH=/usr/bin:/bin"));
    // Absent or empty optional env vars must never be emitted as empty strings.
    assert!(!unit.contains("XDG_DATA_HOME="));
    assert!(!unit.contains("XDG_CONFIG_HOME="));
    assert!(!unit.contains("TMPDIR="));
    assert!(unit.contains("Restart=on-failure"));
    assert!(unit.contains("RestartSec=5"));
    assert!(unit.contains("StandardOutput=null"));
    assert!(unit.contains("StandardError=journal"));
    assert!(unit.contains("WantedBy=default.target"));

    let desktop = render_xdg_desktop(
        "Mail",
        Path::new("/usr/bin/loam-desktop"),
        "mail",
        Some(Path::new("/tmp/loam profile")),
    );
    assert!(desktop.contains("Type=Application"));
    assert!(desktop.contains("NoDisplay=true"));
    assert!(desktop.contains("X-GNOME-Autostart-enabled=true"));
    assert!(desktop.contains(
        r#"Exec="/usr/bin/loam-desktop" engine-run mail --data-dir "/tmp/loam profile""#
    ));
}

#[test]
fn p5_s9_4_profile_scoped_service_ids_differ_from_default() {
    let dir_a = crate::test_dir();
    let dir_b = crate::test_dir();
    assert_eq!(service_id("mail", None).unwrap(), "mail");
    let a = service_id("mail", Some(dir_a.path())).unwrap();
    let b = service_id("mail", Some(dir_b.path())).unwrap();
    assert!(a.starts_with("mail-"));
    assert_eq!(a.len(), "mail-".len() + 8);
    assert_ne!(a, b);
    assert!(service_id("../evil", None).is_err());
}

#[test]
fn p5_s9_4_launch_descriptor_validates_owner_only_and_containment() {
    let data = crate::test_dir();
    let sha = "a".repeat(64);
    let plugin_dir = data.path().join("plugins/mail");
    ensure_dir_owner_only(&plugin_dir).unwrap();
    let bin_dir = plugin_dir.join(&sha).join("engines/target");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let bin_name = if cfg!(windows) {
        "loam-mail.exe"
    } else {
        "loam-mail"
    };
    let bin = bin_dir.join(bin_name);
    std::fs::write(&bin, b"binary").unwrap();

    let desc = LaunchDescriptor {
        plugin_id: "mail".into(),
        bundle_sha256: sha.clone(),
        binary_path: bin.clone(),
        port: 17400,
    };
    write_launch_descriptor(data.path(), &desc, true).unwrap();
    let read_back = read_launch_descriptor(data.path(), "mail", true).unwrap();
    assert_eq!(read_back, desc);

    // Binary outside `<data>/plugins/mail/<bundleSha256>/` is refused.
    let outside = data.path().join(bin_name);
    std::fs::write(&outside, b"evil").unwrap();
    let bad = LaunchDescriptor {
        binary_path: outside,
        ..desc
    };
    assert_eq!(
        bad.validate_under(data.path(), "mail"),
        Err(DESKTOP_STATE_INVALID)
    );
}

#[test]
fn p5_s9_4_stderr_log_rotation_caps_at_1_mib_max_2_files() {
    let dir = crate::test_dir();
    let log = stderr_log_path(dir.path(), "mail");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    // Write 1.5 MiB through `pump_rotated_stderr`: must rotate into `.1` and keep active <= 1 MiB.
    let payload = vec![b'x'; 1_500_000];
    pump_rotated_stderr(&payload[..], &log);
    let active_len = std::fs::metadata(&log).unwrap().len();
    let backup_len = std::fs::metadata(log.with_file_name("plugin-mail.stderr.log.1"))
        .unwrap()
        .len();
    assert!(active_len <= STDERR_LOG_MAX_BYTES, "active={active_len}");
    assert!(backup_len <= STDERR_LOG_MAX_BYTES, "backup={backup_len}");
    assert_eq!(active_len + backup_len, 1_500_000);
}

#[test]
fn p5_s9_4_systemd_live_state_parser_distinguishes_offline_from_running() {
    assert!(is_live_systemd_state("running\n"));
    assert!(is_live_systemd_state("degraded\n"));
    assert!(is_live_systemd_state("starting\n"));
    assert!(!is_live_systemd_state("offline\n"));
    assert!(!is_live_systemd_state(""));
    assert!(!is_live_systemd_state("Failed to connect to bus\n"));
}

#[test]
#[should_panic(expected = "outside service::with_test_service_dir")]
fn a_unit_test_never_reaches_a_real_login_service() {
    // #4256: a unit test that reaches a service call without a test folder panics before it can
    // register a `systemd --user` unit, a LaunchAgent or a `Run` value on the host.
    let _ = test_service_dir(None);
}

#[test]
fn with_test_service_dir_redirects_only_inside_its_closure() {
    let outer = crate::test_dir();
    let inner = crate::test_dir();
    with_test_service_dir(outer.path(), || {
        with_test_service_dir(inner.path(), || {
            assert_eq!(test_service_dir(None).as_deref(), Some(inner.path()));
        });
        assert_eq!(test_service_dir(None).as_deref(), Some(outer.path()));
    });
    assert!(std::panic::catch_unwind(|| test_service_dir(None)).is_err());
}

#[test]
#[should_panic(expected = "outside service::with_test_service_dir")]
fn a_service_entry_point_without_a_test_folder_panics_before_touching_the_host() {
    // The guard holds at an entry point too, not only at `test_service_dir` itself (#4256).
    let data = crate::test_dir();
    let _ = stop_service(data.path(), None, "mail");
}

#[test]
fn is_temp_path_detects_temporary_directories() {
    let temp = crate::test_dir();
    assert!(is_temp_path(
        &temp
            .path()
            .join("plugins/mail/3333/engines/linux-x64/mail-engine")
    ));
    assert!(is_temp_path(&std::env::temp_dir().join("loam-mail-engine")));
    #[cfg(unix)]
    {
        assert!(is_temp_path(Path::new(
            "/tmp/.tmpDAPXzx/plugins/mail/3333/engines/linux-x64/mail-engine"
        )));
        assert!(is_temp_path(Path::new("/var/tmp/loam/mail-engine")));
        assert!(!is_temp_path(Path::new(
            "/home/alice/.local/share/dev.lushly.loam/plugins/mail/abc/engines/linux-x64/mail-engine"
        )));
    }
    #[cfg(windows)]
    {
        assert!(!is_temp_path(Path::new(
            r"C:\Users\alice\AppData\Local\dev.lushly.loam\plugins\mail\abc\engines\win32-x64\mail-engine.exe"
        )));
    }
}

#[test]
fn systemd_enable_refuses_temp_exec_and_uses_fake_dir_and_stub_runner() {
    // #4745: refuse to write or enable a systemd unit whose ExecStart is under a temporary folder,
    // and verify unit writing + systemctl invocation against a fake unit folder and stubbed runner.
    let data = crate::test_dir();
    let unit_dir = crate::test_dir();
    let sha = "3".repeat(64);
    let temp_bin = data
        .path()
        .join("plugins/mail")
        .join(&sha)
        .join("engines/linux-x64/mail-engine");
    let temp_spec = ServiceSpec {
        data: data.path(),
        custom_data_dir: None,
        plugin_id: "mail",
        title: "Mail",
        bundle_sha256: &sha,
        binary_path: &temp_bin,
        port: 17405,
        supervisor_exe: None,
    };
    let mut calls: Vec<Vec<String>> = Vec::new();
    let err = write_and_enable_systemd_with("mail", &temp_spec, unit_dir.path(), |args| {
        calls.push(args.iter().map(|s| (*s).to_owned()).collect());
        Ok(true)
    })
    .unwrap_err();
    assert_eq!(err.code, PLUGIN_SERVICE_FAILED);
    assert!(
        calls.is_empty(),
        "systemctl must not be called for temp ExecStart"
    );
    assert!(
        !unit_dir.path().join("loam-plugin-mail.service").exists(),
        "unit file must not be written for temp ExecStart"
    );

    let non_temp_bin = if cfg!(windows) {
        PathBuf::from(
            r"C:\Users\alice\AppData\Local\dev.lushly.loam\plugins\mail\abc\mail-engine.exe",
        )
    } else {
        PathBuf::from(
            "/home/alice/.local/share/dev.lushly.loam/plugins/mail/abc/engines/linux-x64/mail-engine",
        )
    };
    let real_spec = ServiceSpec {
        binary_path: &non_temp_bin,
        ..temp_spec
    };
    write_and_enable_systemd_with("mail", &real_spec, unit_dir.path(), |args| {
        calls.push(args.iter().map(|s| (*s).to_owned()).collect());
        Ok(true)
    })
    .unwrap();
    let written =
        std::fs::read_to_string(unit_dir.path().join("loam-plugin-mail.service")).unwrap();
    assert!(written.contains("ExecStart=/usr/bin/env -i"));
    assert!(written.contains("mail-engine"));
    assert_eq!(
        calls,
        vec![
            vec!["--user".to_owned(), "daemon-reload".to_owned()],
            vec![
                "--user".to_owned(),
                "enable".to_owned(),
                "--now".to_owned(),
                "loam-plugin-mail.service".to_owned(),
            ],
        ]
    );

    // If `systemctl` fails during daemon-reload or enable, remove the written unit file.
    let fail_dir = crate::test_dir();
    let mut enable_calls = 0usize;
    let err = write_and_enable_systemd_with("mail", &real_spec, fail_dir.path(), |_args| {
        enable_calls += 1;
        Ok(enable_calls == 1)
    })
    .unwrap_err();
    assert_eq!(err.code, PLUGIN_SERVICE_FAILED);
    assert!(
        !fail_dir.path().join("loam-plugin-mail.service").exists(),
        "unit file must be cleaned up when systemctl enable fails"
    );
}

#[test]
fn a_unit_counts_as_stopped_only_when_systemd_says_so_or_there_was_none() {
    use super::retire::systemd_stopped;
    for had_unit in [false, true] {
        for stopped in ["inactive\n", "failed\n", "unknown\n"] {
            assert!(systemd_stopped(had_unit, Some(stopped)));
        }
        for other in ["active\n", "activating\n", "deactivating\n", "reloading\n"] {
            assert!(!systemd_stopped(had_unit, Some(other)), "{other:?}");
        }
        // No answer: the user manager can't be reached, or `systemctl` can't be run.
        for unanswered in [None, Some(""), Some("\n")] {
            assert_eq!(systemd_stopped(had_unit, unanswered), !had_unit);
        }
    }
}

#[test]
fn a_supervisor_reads_what_to_run_only_once_it_holds_the_slot() {
    // `retire` removes the descriptor and then finds the slot free, so a supervisor must not hold one it read before.
    let data = crate::test_dir();
    let data = data.path();
    let held = crate::engine_run::hold_slot(data, "mail", Some(data));
    assert_eq!(
        crate::engine_run::supervise(data, "mail", Some(data), false),
        0,
        "the slot decides first"
    );
    drop(held);
    assert_eq!(
        crate::engine_run::supervise(data, "mail", Some(data), false),
        1,
        "then the missing descriptor"
    );
}

/// Supervises an engine that runs `script` until `enough` accepts how often it has started, or 20 s. Returns that
/// count and what stopping the supervisor answered.
#[cfg(unix)]
fn supervised(script: &str, enough: impl Fn(usize) -> bool) -> (usize, Result<(), &'static str>) {
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};
    let dir = crate::test_dir();
    let data = std::fs::canonicalize(dir.path()).unwrap();
    let sha = "a".repeat(64);
    let bundle = data.join("plugins").join("mail").join(&sha);
    std::fs::create_dir_all(&bundle).unwrap();
    let starts = data.join("starts");
    let binary = bundle.join("engine");
    std::fs::write(
        &binary,
        format!(
            "#!/bin/sh\n{script}\necho start >> '{}'\n[ -z \"$stay\" ] || wait\nexit 1\n",
            starts.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
    let descriptor = LaunchDescriptor {
        plugin_id: "mail".into(),
        bundle_sha256: sha,
        binary_path: binary,
        port: 17400,
    };
    crate::connection::write_owner_only(
        &launch_descriptor_path(&data, "mail", false),
        &serde_json::to_vec(&descriptor).unwrap(),
    )
    .unwrap_or_else(|_| panic!("descriptor"));
    let at = data.clone();
    let supervisor =
        std::thread::spawn(move || crate::engine_run::supervise(&at, "mail", Some(&at), false));
    let count = || {
        std::fs::read_to_string(&starts)
            .unwrap_or_default()
            .lines()
            .count()
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while !enough(count()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let count = count();
    let stopped = crate::engine_run::signal_stop(&data, "mail", Some(&data), false);
    assert_eq!(supervisor.join().unwrap(), 0);
    (count, stopped)
}

// In both, the child holds the engine's stderr for 40 s, past every wait here (#5929).

#[cfg(unix)]
#[test]
fn a_crashed_engine_that_leaves_a_child_is_started_again_and_stops() {
    assert_eq!(supervised("sleep 40 &", |starts| starts == 2), (2, Ok(())));
}

#[cfg(unix)]
#[test]
fn an_engine_whose_child_ignores_the_stop_signal_still_stops() {
    // The child inherits the ignored signal; the engine then takes the default action back.
    let script = "stay=1\ntrap '' TERM\nsleep 40 &\ntrap - TERM";
    assert_eq!(supervised(script, |starts| starts == 1), (1, Ok(())));
}
