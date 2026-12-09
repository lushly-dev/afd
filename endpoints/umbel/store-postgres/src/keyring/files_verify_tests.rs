use super::*;
#[cfg(not(unix))]
use crate::keyring::NAMING_KEY;
#[cfg(not(unix))]
use crate::keyring::files::epoch_map_key;
use crate::keyring::files::{StoredEpochLifecycle, StoredEpochRecord};
use crate::keyring::files_ops::{load_state, save_state};
use crate::keyring::{KeyringBackend, PeriodAllocation};

#[test]
fn save_state_rejects_oversized_state_before_replacing_readable_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open files keyring");
    let res = kr.with_locked_root(|_, root_dir| {
        let mut state = load_state(root_dir)?;
        // Insert one huge synthetic entry pushing serialized JSON cleanly past 16 MiB.
        let huge = "x".repeat(17 * 1024 * 1024);
        state.epochs.insert(
            huge.clone(),
            StoredEpochRecord {
                backend_id: "main".to_owned(),
                schema_name: huge,
                epoch: 1,
                period_id: 1,
                state: StoredEpochLifecycle::Current,
                created_at: 100,
                switched_at: Some(100),
                retired_at: None,
            },
        );
        save_state(root_dir, &state)
    });
    assert!(
        matches!(res, Err(StoreError::TooLarge(_))),
        "state.json exceeding 16 MiB must fail with TooLarge before replacing disk state: {res:?}"
    );
    // Existing readable state on disk must remain intact and loadable.
    let intact = kr.with_locked_root(|_, root_dir| load_state(root_dir));
    assert!(
        intact.is_ok(),
        "previous readable state.json must stay intact"
    );
}

/// Backup verification is refused off Unix (hard-link identity cannot be read from open
/// handles there), so the copy is never verified and there is no report to record (#4065).
#[cfg(not(unix))]
#[test]
fn backup_verification_is_refused_off_unix() {
    let live_dir = tempfile::tempdir().expect("live dir");
    let copy_dir = tempfile::tempdir().expect("copy dir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let res = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &[]);
    assert!(
        matches!(&res, Err(StoreError::Invalid(message)) if message.contains("unsupported on non-Unix")),
        "backup verification must be refused off Unix: {res:?}"
    );
}

// Unix only: it records a verified backup, and verification is refused off Unix (above).
#[cfg(unix)]
#[test]
fn record_backup_verified_rejects_long_lived_byte_drift_without_generation_bump() {
    use crate::keyring::KeyringBackend;

    let live_dir = tempfile::tempdir().expect("live dir");
    let copy_dir = tempfile::tempdir().expect("copy dir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr
        .get_or_create_long_lived("host:cookie")
        .expect("host:cookie");

    // Copy live files keyring into `copy_dir`.
    std::fs::create_dir_all(copy_dir.path().join("long_lived")).expect("mkdir ll");
    std::fs::copy(
        live_dir.path().join("state.json"),
        copy_dir.path().join("state.json"),
    )
    .expect("copy state.json");
    for ent in std::fs::read_dir(live_dir.path().join("long_lived")).expect("read ll") {
        let ent = ent.expect("entry");
        let dst = copy_dir.path().join("long_lived").join(ent.file_name());
        std::fs::copy(ent.path(), &dst).expect("copy ll key");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            copy_dir.path().join("state.json"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
    }

    let report = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &[])
        .expect("initial backup verification succeeds");

    // Simulate a partial host-key rotation that replaced `host:cookie` bytes on disk WITHOUT
    // bumping `state.generation` (e.g. `save_state` failed).
    let replaced_bytes = [0xABu8; KEY_BYTES];
    kr.with_locked_root(|_, root_dir| {
        let ll_dir = open_long_lived_dir(root_dir, false)?.expect("ll dir");
        // Encode filename via `long_lived` directory scan.
        let mut target = None;
        for ent in std::fs::read_dir(live_dir.path().join("long_lived")).unwrap() {
            let fname = ent.unwrap().file_name().to_string_lossy().into_owned();
            if decode_long_lived_filename(&fname).as_deref() == Some("host:cookie") {
                target = Some(fname);
            }
        }
        ll_dir.atomic_replace_0600(&target.expect("host:cookie file"), &replaced_bytes)
    })
    .expect("replace host:cookie bytes");

    let err = kr.record_backup_verified_if_current(1_700_000_000_000, &report.snapshot());
    assert!(
        matches!(err, Err(StoreError::Conflict { .. })),
        "long-lived key byte drift without generation bump must fail with Conflict: {err:?}"
    );
}

#[test]
fn resume_pending_destructions_detailed_returns_completed_epoch_identities() {
    use crate::keyring::KeyringBackend;

    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open files");
    let _ = kr.ensure_epoch_key("main", "s_alpha", 1, 1).expect("ep 1");
    kr.with_locked_root(|_, root_dir| {
        let mut state = load_state(root_dir)?;
        let key = epoch_map_key("main", "s_alpha", 1);
        state.epochs.get_mut(&key).expect("ep 1 rec").state = StoredEpochLifecycle::Destroying;
        save_state(root_dir, &state)
    })
    .expect("mark epoch 1 destroying");

    // Mark epochs in TWO distinct spaces as Destroying and verify scoped resume only drains
    // the requested space without swallowing the sibling space's receipt.
    let _ = kr.ensure_epoch_key("main", "s_beta", 1, 1).expect("beta 1");
    kr.with_locked_root(|_, root_dir| {
        let mut state = load_state(root_dir)?;
        state
            .epochs
            .get_mut(&epoch_map_key("main", "s_beta", 1))
            .expect("beta 1 rec")
            .state = StoredEpochLifecycle::Destroying;
        save_state(root_dir, &state)
    })
    .expect("mark beta epoch 1 destroying");

    let resumed_alpha = kr
        .resume_pending_destructions_detailed(Some(("main", "s_alpha")))
        .expect("resume alpha only");
    assert_eq!(
        resumed_alpha,
        vec![("main".to_owned(), "s_alpha".to_owned(), 1)]
    );
    let resumed_beta = kr
        .resume_pending_destructions_detailed(Some(("main", "s_beta")))
        .expect("resume beta only");
    assert_eq!(
        resumed_beta,
        vec![("main".to_owned(), "s_beta".to_owned(), 1)]
    );
    assert!(kr.list_epochs("main", "s_alpha").expect("list").is_empty());
    assert!(kr.list_epochs("main", "s_beta").expect("list").is_empty());
}

#[cfg(unix)]
#[test]
fn verify_files_copy_rejects_hard_linked_epoch_and_retired_current_epoch() {
    use crate::keyring::KeyringBackend;
    use std::os::unix::fs::PermissionsExt;

    let live_dir = tempfile::tempdir().expect("live dir");
    let copy_dir = tempfile::tempdir().expect("copy dir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr.ensure_epoch_key("main", "s_alpha", 1, 1).expect("ep 1");
    kr.mark_epoch_current("main", "s_alpha", 1)
        .expect("mark current");

    // Build an independent copy first and verify it passes.
    std::fs::create_dir_all(copy_dir.path().join("long_lived")).unwrap();
    let copy_ep_dir = copy_dir.path().join("epochs").join("main").join("s_alpha");
    std::fs::create_dir_all(&copy_ep_dir).unwrap();
    std::fs::copy(
        live_dir.path().join("state.json"),
        copy_dir.path().join("state.json"),
    )
    .unwrap();
    std::fs::set_permissions(
        copy_dir.path().join("state.json"),
        std::fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    for ent in std::fs::read_dir(live_dir.path().join("long_lived")).unwrap() {
        let ent = ent.unwrap();
        let dst = copy_dir.path().join("long_lived").join(ent.file_name());
        std::fs::copy(ent.path(), &dst).unwrap();
        std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let live_ep_file = live_dir
        .path()
        .join("epochs")
        .join("main")
        .join("s_alpha")
        .join("epoch-1.key");
    let copy_ep_file = copy_ep_dir.join("epoch-1.key");
    std::fs::copy(&live_ep_file, &copy_ep_file).unwrap();
    std::fs::set_permissions(&copy_ep_file, std::fs::Permissions::from_mode(0o600)).unwrap();
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];
    verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("independent copy verifies");

    // 1. Replace copy epoch file with a hard link to the live epoch file -> MUST reject!
    std::fs::remove_file(&copy_ep_file).unwrap();
    std::fs::hard_link(&live_ep_file, &copy_ep_file).unwrap();
    let hl_err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected);
    assert!(
        matches!(hl_err, Err(StoreError::Invalid(_))),
        "hard-linked epoch key must be rejected with Invalid: {hl_err:?}"
    );

    // Restore independent copy, then flip live `current` epoch 1 to `retired` in copy state.
    std::fs::remove_file(&copy_ep_file).unwrap();
    std::fs::copy(&live_ep_file, &copy_ep_file).unwrap();
    std::fs::set_permissions(&copy_ep_file, std::fs::Permissions::from_mode(0o600)).unwrap();
    let state_raw = std::fs::read_to_string(copy_dir.path().join("state.json")).unwrap();
    std::fs::write(
        copy_dir.path().join("state.json"),
        state_raw.replace("\"state\": \"current\"", "\"state\": \"retired\""),
    )
    .unwrap();
    let state_err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected);
    assert!(
        matches!(state_err, Err(StoreError::Corrupt(_))),
        "copy marking live current epoch as retired must be rejected with Corrupt: {state_err:?}"
    );
}

#[cfg(unix)]
#[test]
fn verify_files_copy_rejects_invalid_generation_and_tampered_retired_at() {
    use crate::keyring::KeyringBackend;
    use std::os::unix::fs::PermissionsExt;

    let live_dir = tempfile::tempdir().expect("live dir");
    let copy_dir = tempfile::tempdir().expect("copy dir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr.ensure_epoch_key("main", "s_alpha", 1, 1).expect("ep 1");
    kr.mark_epoch_current("main", "s_alpha", 1).expect("cur 1");
    let _ = kr.ensure_epoch_key("main", "s_alpha", 2, 2).expect("ep 2");
    kr.mark_epoch_current("main", "s_alpha", 2).expect("cur 2");
    kr.mark_epoch_retired("main", "s_alpha", 1).expect("ret 1");

    // Build clean independent copy.
    std::fs::create_dir_all(copy_dir.path().join("long_lived")).unwrap();
    let copy_ep_dir = copy_dir.path().join("epochs").join("main").join("s_alpha");
    std::fs::create_dir_all(&copy_ep_dir).unwrap();
    let copy_state_path = copy_dir.path().join("state.json");
    std::fs::copy(live_dir.path().join("state.json"), &copy_state_path).unwrap();
    std::fs::set_permissions(&copy_state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    for ent in std::fs::read_dir(live_dir.path().join("long_lived")).unwrap() {
        let ent = ent.unwrap();
        let dst = copy_dir.path().join("long_lived").join(ent.file_name());
        std::fs::copy(ent.path(), &dst).unwrap();
        std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    for ep in [1u64, 2] {
        let src = live_dir
            .path()
            .join("epochs")
            .join("main")
            .join("s_alpha")
            .join(format!("epoch-{ep}.key"));
        let dst = copy_ep_dir.join(format!("epoch-{ep}.key"));
        std::fs::copy(&src, &dst).unwrap();
        std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let expected = vec![
        ("main".to_owned(), "s_alpha".to_owned(), 1),
        ("main".to_owned(), "s_alpha".to_owned(), 2),
    ];
    let base_state = std::fs::read_to_string(&copy_state_path).unwrap();
    verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("clean copy verifies");

    // 1. Copy with generation 0, u64::MAX, or > live generation must be rejected.
    let mut parsed: serde_json::Value = serde_json::from_str(&base_state).unwrap();
    let live_gen = parsed["generation"].as_u64().unwrap();
    for bad_gen in [0u64, u64::MAX, live_gen + 5] {
        parsed["generation"] = serde_json::json!(bad_gen);
        std::fs::write(
            &copy_state_path,
            serde_json::to_vec_pretty(&parsed).unwrap(),
        )
        .unwrap();
        std::fs::set_permissions(&copy_state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected);
        assert!(
            matches!(err, Err(StoreError::Corrupt(_))),
            "generation={bad_gen} must be rejected: {err:?}"
        );
    }

    // 2. Copy retired epoch with NULL retiredAt or backdated retiredAt must be rejected.
    let mut parsed: serde_json::Value = serde_json::from_str(&base_state).unwrap();
    let ep1 = parsed["epochs"]
        .get_mut("main/s_alpha/1")
        .expect("ep1 entry");
    let orig_retired_at = ep1["retiredAt"].as_i64().expect("retiredAt present");
    ep1["retiredAt"] = serde_json::Value::Null;
    std::fs::write(
        &copy_state_path,
        serde_json::to_vec_pretty(&parsed).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&copy_state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(
        matches!(
            verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "retired epoch with NULL retiredAt must be rejected"
    );

    let mut parsed: serde_json::Value = serde_json::from_str(&base_state).unwrap();
    parsed["epochs"]["main/s_alpha/1"]["retiredAt"] =
        serde_json::json!(orig_retired_at - 86_400_000);
    std::fs::write(
        &copy_state_path,
        serde_json::to_vec_pretty(&parsed).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&copy_state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(
        matches!(
            verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "retired epoch with backdated retiredAt must be rejected"
    );

    // 3. `current` epoch 2 carrying a pre-populated `retiredAt` must be rejected.
    let mut parsed: serde_json::Value = serde_json::from_str(&base_state).unwrap();
    parsed["epochs"]["main/s_alpha/2"]["retiredAt"] = serde_json::json!(1_700_000_000_000i64);
    std::fs::write(
        &copy_state_path,
        serde_json::to_vec_pretty(&parsed).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&copy_state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(
        matches!(
            verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "current epoch with pre-populated retiredAt must be rejected"
    );

    // 4. Tampered map key & backend_id sentinels must never appear in verifier errors.
    let mut parsed: serde_json::Value = serde_json::from_str(&base_state).unwrap();
    let mut rec = parsed["epochs"]["main/s_alpha/2"].clone();
    rec["backendId"] = serde_json::json!("SENTINEL_FILES_BACKEND_890");
    parsed["epochs"]
        .as_object_mut()
        .unwrap()
        .insert("SENTINEL_FILES_MAPKEY_889".to_owned(), rec);
    std::fs::write(
        &copy_state_path,
        serde_json::to_vec_pretty(&parsed).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&copy_state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect_err("tampered map key must fail");
    assert!(matches!(err, StoreError::Corrupt(_)));
    let msg = err.to_string();
    assert!(
        !msg.contains("SENTINEL_FILES_MAPKEY_889"),
        "leaked map key: {msg}"
    );
    assert!(
        !msg.contains("SENTINEL_FILES_BACKEND_890"),
        "leaked backend: {msg}"
    );
}

#[cfg(unix)]
#[test]
fn record_backup_verified_rejects_live_epoch_key_material_change_without_state_change() {
    use std::os::unix::fs::PermissionsExt;

    use crate::keyring::KeyringBackend;

    let live_dir = tempfile::tempdir().expect("live tempdir");
    let copy_dir = tempfile::tempdir().expect("copy tempdir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr.ensure_epoch_key("main", "s_alpha", 1, 1).expect("ep1");

    copy_tree_0600(live_dir.path(), copy_dir.path());
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];
    let report = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("initial copy verification succeeds");
    assert!(
        report
            .verified_epoch_digests
            .contains_key(&("main".to_owned(), "s_alpha".to_owned(), 1)),
        "report must retain verified epoch key digest"
    );

    // Overwrite the live epoch key file bytes WITHOUT changing `state.json` or generation.
    let live_ep_file = live_dir
        .path()
        .join("epochs")
        .join("main")
        .join("s_alpha")
        .join("epoch-1.key");
    let mut altered = std::fs::read(&live_ep_file).expect("read live ep1");
    altered[0] ^= 0xff;
    std::fs::write(&live_ep_file, &altered).expect("overwrite live ep1");
    std::fs::set_permissions(&live_ep_file, std::fs::Permissions::from_mode(0o600)).unwrap();

    let err = kr
        .record_backup_verified_if_current(1_700_000_000_000, &report.snapshot())
        .expect_err("mutated live epoch key material must fail with Conflict");
    assert!(
        matches!(err, StoreError::Conflict { .. }),
        "expected Conflict on live epoch material drift, got {err:?}"
    );
    assert_eq!(
        kr.root_key_info()
            .expect("read root info")
            .last_verified_at_ms,
        None,
        "last_verified_at must remain unset on Conflict"
    );
}

#[cfg(unix)]
#[test]
fn files_verify_rejects_corrupt_period_id_even_when_key_bytes_match() {
    use std::os::unix::fs::PermissionsExt;

    use crate::keyring::KeyringBackend;

    let live_dir = tempfile::tempdir().expect("live tempdir");
    let copy_dir = tempfile::tempdir().expect("copy tempdir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr.ensure_epoch_key("main", "s_alpha", 1, 1).expect("ep1");
    kr.mark_epoch_current("main", "s_alpha", 1).expect("cur1");

    copy_tree_0600(live_dir.path(), copy_dir.path());
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];
    verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("unmodified copy passes");

    // 1. Mutate ONLY `periodId` in the copy's `state.json` to `u64::MAX` (range guard).
    let copy_state = copy_dir.path().join("state.json");
    let clean_copy_state = std::fs::read_to_string(&copy_state).unwrap();
    let mut parsed: serde_json::Value = serde_json::from_str(&clean_copy_state).unwrap();
    parsed["epochs"]["main/s_alpha/1"]["periodId"] = serde_json::json!(u64::MAX);
    std::fs::write(&copy_state, serde_json::to_vec_pretty(&parsed).unwrap()).unwrap();
    std::fs::set_permissions(&copy_state, std::fs::Permissions::from_mode(0o600)).unwrap();

    let err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect_err("u64::MAX period_id must be rejected even when key bytes match");
    assert!(matches!(err, StoreError::Corrupt(_)), "got {err:?}");

    // 2. Mutate ONLY `periodId` to an in-range wrong value (99 vs live 1) -> live-mismatch branch.
    parsed["epochs"]["main/s_alpha/1"]["periodId"] = serde_json::json!(99u64);
    std::fs::write(&copy_state, serde_json::to_vec_pretty(&parsed).unwrap()).unwrap();
    std::fs::set_permissions(&copy_state, std::fs::Permissions::from_mode(0o600)).unwrap();

    let err_mismatch = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect_err("in-range mismatched period_id must be rejected");
    assert!(
        matches!(err_mismatch, StoreError::Corrupt(ref m) if m.contains("period_id does not match")),
        "expected live period_id mismatch Corrupt, got {err_mismatch:?}"
    );

    // 3. Restore clean copy, verify it, then mutate ONLY live `state.json` `periodId` (without
    // bumping generation or changing key bytes) -> lock-bound digest rejects commit.
    std::fs::write(&copy_state, &clean_copy_state).unwrap();
    std::fs::set_permissions(&copy_state, std::fs::Permissions::from_mode(0o600)).unwrap();
    let report = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("restored clean copy passes");

    let live_state = live_dir.path().join("state.json");
    let mut live_parsed: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&live_state).unwrap()).unwrap();
    live_parsed["epochs"]["main/s_alpha/1"]["periodId"] = serde_json::json!(99u64);
    std::fs::write(
        &live_state,
        serde_json::to_vec_pretty(&live_parsed).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&live_state, std::fs::Permissions::from_mode(0o600)).unwrap();

    let err_locked = kr
        .record_backup_verified_if_current(1_700_000_000_000, &report.snapshot())
        .expect_err("mutated live period_id between verify and record must fail with Conflict");
    assert!(
        matches!(
            err_locked,
            StoreError::Conflict { current: Some(ref msg) }
                if msg.contains("key material or metadata changed")
        ),
        "expected period_id-bound digest Conflict message, got {err_locked:?}"
    );
    assert_eq!(
        kr.root_key_info()
            .expect("read root info")
            .last_verified_at_ms,
        None,
        "last_verified_at_ms must stay unset after locked period_id Conflict"
    );
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn verify_files_copy_rejects_hard_link_to_destroying_epoch_at_crash_boundary() {
    use std::os::unix::fs::PermissionsExt;

    use crate::keyring::KeyringBackend;

    let live_dir = tempfile::tempdir().expect("live dir");
    let copy_dir = tempfile::tempdir().expect("copy dir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    kr.ensure_epoch_key("main", "s_alpha", 1, 1)
        .expect("epoch 1");
    kr.mark_epoch_current("main", "s_alpha", 1)
        .expect("current 1");
    kr.ensure_epoch_key("main", "s_alpha", 2, 2)
        .expect("epoch 2");
    kr.mark_epoch_current("main", "s_alpha", 2)
        .expect("current 2");
    kr.mark_epoch_retired("main", "s_alpha", 1)
        .expect("retire 1");

    // Take a backup copy before destruction, then hard-link backup's epoch-1.key to live.
    copy_tree_0600(live_dir.path(), copy_dir.path());
    let live_ep1 = live_dir.path().join("epochs/main/s_alpha/epoch-1.key");
    let copy_ep1 = copy_dir.path().join("epochs/main/s_alpha/epoch-1.key");
    let ep1_bytes = std::fs::read(&copy_ep1).expect("read ep1 bytes");
    std::fs::remove_file(&copy_ep1).expect("remove copied ep1");
    std::fs::hard_link(&live_ep1, &copy_ep1).expect("hard link ep1");

    // Simulate a crash between persisting `state = "destroying"` in live state.json and
    // overwriting/unlinking live `epoch-1.key`.
    let live_state = live_dir.path().join("state.json");
    let mut live_parsed: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&live_state).unwrap()).unwrap();
    live_parsed["epochs"]["main/s_alpha/1"]["state"] = serde_json::json!("destroying");
    std::fs::write(
        &live_state,
        serde_json::to_vec_pretty(&live_parsed).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&live_state, std::fs::Permissions::from_mode(0o600)).unwrap();

    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 2)];
    let err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect_err("hard-linked backup to live Destroying epoch must be rejected");
    assert!(
        matches!(err, StoreError::Invalid(ref m) if m.contains("hard-linked")),
        "expected hard-linked Invalid error, got {err:?}"
    );

    // Replacing the hard link with an independent copy verifies cleanly.
    std::fs::remove_file(&copy_ep1).expect("remove hard-linked ep1");
    std::fs::write(&copy_ep1, &ep1_bytes).expect("write independent ep1");
    std::fs::set_permissions(&copy_ep1, std::fs::Permissions::from_mode(0o600))
        .expect("chmod independent ep1");
    verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("independent copy passes even while live epoch 1 is Destroying");
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn verify_files_copy_rejects_unrecorded_epoch_key_file() {
    use std::os::unix::fs::PermissionsExt;

    use crate::keyring::KeyringBackend;

    let live_dir = tempfile::tempdir().expect("live dir");
    let copy_dir = tempfile::tempdir().expect("copy dir");
    let kr = FilesKeyring::open(live_dir.path()).expect("open live");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    kr.ensure_epoch_key("main", "s_alpha", 1, 1)
        .expect("epoch 1");
    kr.mark_epoch_current("main", "s_alpha", 1)
        .expect("current 1");

    copy_tree_0600(live_dir.path(), copy_dir.path());
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];
    verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("clean copy verifies");

    // Plant an unrecorded canonical `epoch-2.key` absent from `state.json`: restoring this
    // copy would break the next rotation (`ensure_epoch_key(..., 2, ...)` fails with Corrupt).
    let orphan_ep2 = copy_dir.path().join("epochs/main/s_alpha/epoch-2.key");
    std::fs::write(&orphan_ep2, [0xABu8; KEY_BYTES]).expect("write orphan epoch-2.key");
    std::fs::set_permissions(&orphan_ep2, std::fs::Permissions::from_mode(0o600))
        .expect("chmod orphan");
    let err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect_err("unrecorded epoch-2.key must be rejected");
    assert!(
        matches!(err, StoreError::Corrupt(ref m) if m.contains("unrecorded epoch key file")),
        "expected unrecorded epoch key file Corrupt, got {err:?}"
    );

    std::fs::remove_file(&orphan_ep2).expect("remove orphan");
    verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect("removing unrecorded epoch file restores valid copy");
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn files_epoch_alloc_marks_allocated_when_post_publication_save_state_fails() {
    use std::os::unix::fs::PermissionsExt;

    use crate::keyring::{KeyringBackend, PeriodAllocation};

    let dir = tempfile::tempdir().expect("dir");
    let kr = FilesKeyring::open(dir.path()).expect("open");
    kr.ensure_epoch_key("main", "s_alpha", 1, 1)
        .expect("epoch 1");
    kr.mark_epoch_current("main", "s_alpha", 1)
        .expect("current 1");

    // Record `PendingCreate` for epoch 2 in `state.json` without creating `epoch-2.key` yet, then
    // chmod the keyring root `0o500` so `create_once_0600` in `epochs/main/s_alpha/` (`0o700`)
    // succeeds and publishes `epoch-2.key`, while the final `save_state` in root (`0o500`) fails
    // with EACCES. `EpochAllocError.allocated` MUST be `true` so `store-rekey` disables retry.
    let state_path = dir.path().join("state.json");
    let mut parsed: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).unwrap()).unwrap();
    parsed["epochs"]["main/s_alpha/2"] = serde_json::json!({
        "backendId": "main",
        "schemaName": "s_alpha",
        "epoch": 2,
        "periodId": 1u64 << 60,
        "state": "pending_create",
        "createdAt": 1000,
        "switchedAt": null,
        "retiredAt": null
    });
    std::fs::write(&state_path, serde_json::to_vec_pretty(&parsed).unwrap()).unwrap();
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500))
        .expect("chmod root 0500");
    // Root (euid 0 / CAP_DAC_OVERRIDE) bypasses mode 0o500 permission checks; probe first.
    let probe = dir.path().join(".eacces-probe");
    if std::fs::write(&probe, b"").is_ok() {
        let _ = std::fs::remove_file(&probe);
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
            .expect("restore root 0700");
        return;
    }
    let res = kr.ensure_epoch_key_in_allocation_detailed(
        "main",
        "s_alpha",
        2,
        PeriodAllocation::FreshNext,
    );
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
        .expect("restore root 0700");

    let err = res.expect_err("save_state failure in 0500 root must error");
    assert!(
        err.allocated,
        "EpochAllocError.allocated must be true after epoch-2.key was published on disk: {err:?}"
    );
    assert!(!err.commit_unknown);
    assert!(
        dir.path().join("epochs/main/s_alpha/epoch-2.key").exists(),
        "epoch-2.key must have been published before save_state failed"
    );
}

#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn files_pending_create_with_existing_key_reports_metadata_recovered() {
    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open");
    let _ = kr
        .ensure_epoch_key("main", "s_alpha", 1, 1)
        .expect("epoch 1");
    let ep2 = kr
        .ensure_epoch_key("main", "s_alpha", 2, 1u64 << 60)
        .expect("epoch 2");

    // Simulate a crash AFTER `epoch-2.key` was durably linked on disk and BEFORE `state.json`
    // promoted `pending_create` -> `created`.
    let state_path = dir.path().join("state.json");
    let mut parsed: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
    parsed["epochs"]["main/s_alpha/2"]["state"] = serde_json::json!("pending_create");
    std::fs::write(&state_path, serde_json::to_vec_pretty(&parsed).unwrap()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    let outcome = kr
        .ensure_epoch_key_in_allocation_detailed("main", "s_alpha", 2, PeriodAllocation::FreshNext)
        .expect("recover pending_create with existing key file");
    assert_eq!(outcome.key.as_bytes(), ep2.as_bytes());
    assert!(
        !outcome.created,
        "recovered epoch must report created=false"
    );
    assert!(
        !outcome.published,
        "already-linked key file must keep published=false"
    );
    assert!(
        outcome.metadata_recovered,
        "promoting PendingCreate -> Created must report metadata_recovered=true"
    );

    // Calling again once already `Created` is read-only: no publication and no metadata recovery.
    let again = kr
        .ensure_epoch_key_in_allocation_detailed("main", "s_alpha", 2, PeriodAllocation::FreshNext)
        .expect("read already-created epoch");
    assert!(!again.created);
    assert!(!again.published);
    assert!(!again.metadata_recovered);
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn files_host_rotate_invalidates_backup_before_publish_and_recovers_pending_state() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr
        .get_or_create_long_lived("host:alpha")
        .expect("host:alpha");
    let _ = kr
        .ensure_epoch_key("main", "s_alpha", 1, 1)
        .expect("epoch 1");

    // Take and verify an independent backup copy so `last_verified_at_ms` is populated.
    let backup = tempfile::tempdir().expect("backup dir");
    copy_tree_0600(dir.path(), backup.path());
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];
    let report =
        verify_files_keyring_copy_inner(backup.path(), &kr, &naming, &expected).expect("verify");
    kr.record_backup_verified_if_current(1_700_000_000_000, &report.snapshot())
        .expect("stamp verified");
    assert_eq!(
        kr.root_key_info().expect("info").last_verified_at_ms,
        Some(1_700_000_000_000)
    );

    // 1. Make `long_lived/` read-only (0500) so logical validation of `host:alpha` succeeds,
    //    Phase 1 durably clears `last_verified_at_ms` and bumps `generation`, and Phase 2 fails
    //    on the very first replacement temp-file creation.
    let gen_before = kr.generation().expect("gen before");
    let long_lived_dir = dir.path().join("long_lived");
    std::fs::set_permissions(&long_lived_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod long_lived 0500");

    let err = kr
        .rotate_host_keys_detailed()
        .expect_err("first-key write failure in read-only long_lived dir must error");
    std::fs::set_permissions(&long_lived_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore long_lived 0700");
    assert!(err.rotated.is_empty());
    assert!(
        err.state_mutated,
        "pre-publish invalidation must report state_mutated=true"
    );
    assert_eq!(
        kr.root_key_info()
            .expect("info after fail")
            .last_verified_at_ms,
        None,
        "last_verified_at_ms must already be cleared before any replacement key is published"
    );
    assert_eq!(kr.generation().expect("gen after fail"), gen_before + 1);

    // 2. Simulate a SIGKILL right after Phase 1 (`pendingHostRotation: true`, `lastVerifiedAtMs: null`):
    //    both `verify_files_keyring_copy_inner` and `record_backup_verified_if_current` must
    //    refuse, and re-running `rotate_host_keys` must recover cleanly.
    let state_path = dir.path().join("state.json");
    let mut parsed: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
    parsed["pendingHostRotation"] = serde_json::json!(true);
    parsed["lastVerifiedAtMs"] = serde_json::Value::Null;
    std::fs::write(&state_path, serde_json::to_vec_pretty(&parsed).unwrap()).unwrap();
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).unwrap();

    assert!(
        matches!(
            kr.record_backup_verified_if_current(1_700_000_005_000, &report.snapshot()),
            Err(StoreError::Conflict { .. })
        ),
        "record_backup_verified_if_current must reject interrupted pendingHostRotation"
    );
    let torn_backup = tempfile::tempdir().expect("torn backup");
    copy_tree_0600(dir.path(), torn_backup.path());
    assert!(
        matches!(
            verify_files_keyring_copy_inner(torn_backup.path(), &kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "backup captured with pendingHostRotation=true must fail verification"
    );

    let gen_before_recover = kr.generation().expect("gen before recover");
    let rotated = kr
        .rotate_host_keys()
        .expect("re-running rotate_host_keys recovers pendingHostRotation");
    assert_eq!(rotated, vec!["host:alpha".to_owned()]);
    assert_eq!(
        kr.generation().expect("gen after recover"),
        gen_before_recover + 2
    );
    let fresh_backup = tempfile::tempdir().expect("fresh backup");
    copy_tree_0600(dir.path(), fresh_backup.path());
    let fresh_report =
        verify_files_keyring_copy_inner(fresh_backup.path(), &kr, &naming, &expected)
            .expect("fresh backup after recovery verifies cleanly");
    kr.record_backup_verified_if_current(1_700_000_010_000, &fresh_report.snapshot())
        .expect("fresh verification commits cleanly after recovery");
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used)]
fn read_dir_names_reopens_directory_without_sharing_offset() {
    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open");
    let _ = kr.get_or_create_long_lived("host:a").expect("host:a");
    let _ = kr.get_or_create_long_lived("host:b").expect("host:b");
    let root = DirHandle::open_root_readonly(dir.path()).expect("open root");
    let ll = open_long_lived_dir(&root, false)
        .expect("open ll")
        .expect("ll exists");
    let mut first = read_dir_names(&ll).expect("first listing");
    let mut second = read_dir_names(&ll).expect("second listing on same DirHandle");
    first.sort();
    second.sort();
    assert_eq!(first.len(), 2);
    assert_eq!(
        first, second,
        "Dir::read_from must not exhaust dir.fd seek offset across calls"
    );
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used)]
fn files_epoch_alloc_separates_intent_recorded_from_key_publication() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open");
    let _ = kr
        .ensure_epoch_key("main", "s_alpha", 1, 1)
        .expect("epoch 1");

    // Make `epochs/main/s_alpha` read-only (0o500) while root stays writable (0o700):
    // Phase 1 persists `PendingCreate` in `state.json`, then Phase 2 fails BEFORE publishing
    // `epoch-2.key`. `err.allocated` MUST be `false` while `err.intent_recorded` MUST be `true`!
    let ep_dir = dir.path().join("epochs/main/s_alpha");
    std::fs::set_permissions(&ep_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod ep_dir 0500");
    let probe = ep_dir.join(".eacces-probe");
    if std::fs::write(&probe, b"").is_ok() {
        let _ = std::fs::remove_file(&probe);
        std::fs::set_permissions(&ep_dir, std::fs::Permissions::from_mode(0o700))
            .expect("restore ep_dir 0700");
        return;
    }

    let res = kr.ensure_epoch_key_in_allocation_detailed(
        "main",
        "s_alpha",
        2,
        PeriodAllocation::FreshNext,
    );
    std::fs::set_permissions(&ep_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore ep_dir 0700");

    let err = res.expect_err("Phase 2 link in 0500 epoch dir must fail");
    assert!(
        !err.allocated,
        "allocated must stay false when epoch-2.key was never published: {err:?}"
    );
    assert!(
        err.intent_recorded,
        "intent_recorded must be true when Phase 1 wrote PendingCreate before Phase 2 failed: {err:?}"
    );
    assert!(!err.commit_unknown);
    assert!(
        !ep_dir.join("epoch-2.key").exists(),
        "epoch-2.key must not exist on disk"
    );
}

#[cfg(unix)]
#[test]
fn pr2_review_rejects_internal_hard_linked_epochs_within_backup() {
    let live_dir = tempfile::tempdir().expect("live");
    let copy_dir = tempfile::tempdir().expect("copy");
    let kr = FilesKeyring::open(live_dir.path()).expect("open");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = kr.ensure_epoch_key("main", "s_src", 1, 1).expect("ep1 src");
    kr.copy_epoch_keys("main", "s_src", "s_dst", &[1])
        .expect("copy epoch to sibling schema");

    copy_tree_0600(live_dir.path(), copy_dir.path());
    // Deduplicate the two identical epoch files inside the backup copy with an internal hard link.
    let src_file = copy_dir.path().join("epochs/main/s_src/epoch-1.key");
    let dst_file = copy_dir.path().join("epochs/main/s_dst/epoch-1.key");
    std::fs::remove_file(&dst_file).expect("rm dst");
    std::fs::hard_link(&src_file, &dst_file).expect("internal hard link");

    let expected = vec![
        ("main".to_owned(), "s_src".to_owned(), 1),
        ("main".to_owned(), "s_dst".to_owned(), 1),
    ];
    let err = verify_files_keyring_copy_inner(copy_dir.path(), &kr, &naming, &expected)
        .expect_err("internal hard-linked epoch files within backup copy must be rejected");
    assert!(
        matches!(err, StoreError::Corrupt(_) | StoreError::Invalid(_)),
        "expected Corrupt/Invalid for internal hard link, got {err:?}"
    );
}

#[cfg(unix)]
#[allow(clippy::expect_used)]
fn copy_tree_0600(src: &std::path::Path, dst: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;

    std::fs::create_dir_all(dst).expect("mkdir");
    std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o700)).expect("chmod dir");
    for ent in std::fs::read_dir(src).expect("readdir") {
        let ent = ent.expect("entry");
        let name = ent.file_name();
        if name.to_string_lossy().starts_with('.') || name == "keyring.lock" {
            continue;
        }
        let src_p = ent.path();
        let dst_p = dst.join(&name);
        if src_p.is_dir() {
            copy_tree_0600(&src_p, &dst_p);
        } else {
            std::fs::copy(&src_p, &dst_p).expect("copy");
            std::fs::set_permissions(&dst_p, std::fs::Permissions::from_mode(0o600))
                .expect("chmod file");
        }
    }
}
