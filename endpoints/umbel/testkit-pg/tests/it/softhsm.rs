//! Throwaway SoftHSM PKCS#11 token tests: fail-closed binary and module discovery, isolated
//! initialisation via `softhsm2-util`, concurrent token isolation, and cleanup on drop.

use std::fs;
use std::path::PathBuf;

use umbel_testkit_pg::{SoftHsmBinaries, SoftHsmToken};

#[test]
fn missing_softhsm_binaries_fail_closed() {
    let empty = tempfile::tempdir().expect("tempdir");
    let missing_util = empty.path().join("softhsm2-util");
    let missing_mod = empty.path().join("libsofthsm2.so");

    let err = SoftHsmBinaries::from_paths(missing_util, missing_mod.clone())
        .expect_err("missing util must fail closed");
    assert!(
        err.to_string().contains("softhsm2-util") && err.to_string().contains("SETUP.md"),
        "unexpected error: {err}"
    );

    let bins = SoftHsmBinaries::discover().expect("discover installed SoftHSM");
    let err_mod = SoftHsmBinaries::from_paths(bins.util().to_path_buf(), missing_mod)
        .expect_err("missing module must fail closed");
    assert!(
        err_mod.to_string().contains("PKCS#11 module") && err_mod.to_string().contains("SETUP.md"),
        "unexpected error: {err_mod}"
    );

    // An existing but unloadable file passed as the PKCS#11 module must fail token init.
    let bogus_mod = empty.path().join("not-a-pkcs11-library.so");
    fs::write(&bogus_mod, b"not a shared library").expect("write bogus module");
    let bogus_bins =
        SoftHsmBinaries::from_paths(bins.util().to_path_buf(), bogus_mod).expect("files exist");
    let err_load = SoftHsmToken::with_binaries_and_label(bogus_bins, "umbel-bad-mod")
        .expect_err("unloadable PKCS#11 module must fail token initialization");
    assert!(
        err_load
            .to_string()
            .contains("softhsm2-util --init-token failed"),
        "unexpected error: {err_load}"
    );
}

#[test]
fn initializes_isolated_softhsm_token_and_cleans_up_on_drop() {
    let first = SoftHsmToken::new().expect("init first SoftHSM token");
    let second = SoftHsmToken::new().expect("init second SoftHSM token");

    assert_ne!(first.label(), second.label());
    assert_ne!(first.token_dir(), second.token_dir());
    assert!(first.label().len() <= 32);
    assert!(first.module_path().is_file());
    assert!(first.config_path().is_file());
    assert_eq!(
        fs::read_to_string(first.pin_file()).expect("read pin file"),
        first.user_pin()
    );

    let slots = first.show_slots().expect("softhsm2-util --show-slots");
    assert!(
        slots.contains(first.label()),
        "slot listing must contain token label `{}`:\n{slots}",
        first.label()
    );
    assert!(
        slots.contains("Initialized:      yes") || slots.contains("Initialized: yes"),
        "slot listing must show initialised token:\n{slots}"
    );
    assert!(
        !slots.contains(second.label()),
        "first token's SOFTHSM2_CONF must not see second token `{}`:\n{slots}",
        second.label()
    );

    let config_path: PathBuf = first.config_path().to_path_buf();
    let token_dir: PathBuf = first.token_dir().to_path_buf();
    let pin_file: PathBuf = first.pin_file().to_path_buf();

    drop(first);

    assert!(
        !config_path.exists(),
        "softhsm2.conf must be removed on drop"
    );
    assert!(!token_dir.exists(), "token_dir must be removed on drop");
    assert!(!pin_file.exists(), "pin_file must be removed on drop");

    // Second token remains unaffected after first is dropped.
    let second_slots = second.show_slots().expect("second token still readable");
    assert!(second_slots.contains(second.label()));
}
