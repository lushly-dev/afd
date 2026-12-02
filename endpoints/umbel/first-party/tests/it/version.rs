//! `umbel-first-party --version` reports the first-party crate's own name and version rather than
//! the underlying `umbel` library crate's (first-hosted-release.spec.md, section 2; #3625).

use std::process::Command;

use crate::support::binary::BIN;

#[test]
fn version_flags_report_first_party_name_and_crate_version() {
    let expected = format!("umbel-first-party {}", env!("CARGO_PKG_VERSION"));
    for flag in ["--version", "-V"] {
        let output = Command::new(BIN)
            .arg(flag)
            .output()
            .expect("spawn umbel-first-party");
        assert!(
            output.status.success(),
            "{flag} exited with {:?}: {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).expect("utf-8 stdout");
        assert_eq!(stdout.trim(), expected, "for {flag}");
        assert!(
            output.stderr.is_empty(),
            "unexpected stderr for {flag}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
