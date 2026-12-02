//! Certification (phase 6 specification, sections 2.4 and 3.3; D134, D141, D235): a backend
//! kind is certified for store traits version 4 at [`CertificationScope::Full`] when suite
//! version 4 runs whole (38 groups, including `state_*`) with no failure and no skip, or at
//! [`CertificationScope::Space`] when all 30 space groups run with no failure and no skip.
//! [`Report::assert_certified`] and [`Report::assert_space_certified`] hold a run to that and
//! build the `certification.v1.json` report; [`Certification::sign`] adds its `mac` under the
//! key the host attests with (the keyring's `attest` key, section 4.7). A `Space` report never
//! satisfies a check that requires `Full` (such as `deployment.state`).

use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;

use super::{
    GROUP_NAMES, Outcome, Report, SPACE_GROUP_NAMES, SUITE_VERSION, space_suite_cases, suite_cases,
};
use crate::backend::{BackendDescriptor, BackendKind, ServerInfo};
use crate::canonical::canonical_json;
use crate::memory::{Millis, format_instant};

/// The report's own version (`certification.v1.json`).
pub const CERTIFICATION_REPORT_VERSION: u32 = 1;

/// Which part of the conformance suite a certification report covers (D134, D235).
///
/// A [`Self::Space`] report certifies all 30 space-store groups and can serve spaces
/// (`spaces.<id>.backend`), but **never** satisfies a check requiring host-state stores
/// (`deployment.state`, which requires [`Self::Full`]). A [`Self::Full`] report certifies all 38
/// groups (space stores plus the 8 `state_*` groups) and satisfies both scopes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CertificationScope {
    /// Space stores only (30 groups); never satisfies a `Full` / host-state requirement.
    Space,
    /// Space stores and all 8 host-state stores (38 groups).
    Full,
}

impl CertificationScope {
    /// Wire spelling (`"space"` or `"full"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Space => "space",
            Self::Full => "full",
        }
    }

    /// Whether a passing report with scope `self` satisfies a requirement for `required`.
    #[must_use]
    pub const fn satisfies(self, required: Self) -> bool {
        match (self, required) {
            (Self::Full, Self::Space | Self::Full) | (Self::Space, Self::Space) => true,
            (Self::Space, Self::Full) => false,
        }
    }

    /// Registry-derived `(groups, cases)` expected for this certification scope.
    #[must_use]
    pub fn expected_suite_counts(self) -> (u32, u32) {
        let (groups, cases) = match self {
            Self::Space => (
                SPACE_GROUP_NAMES.len(),
                space_suite_cases()
                    .iter()
                    .map(|(_, c)| c.len())
                    .sum::<usize>(),
            ),
            Self::Full => (
                GROUP_NAMES.len(),
                suite_cases().iter().map(|(_, c)| c.len()).sum::<usize>(),
            ),
        };
        (
            u32::try_from(groups).unwrap_or(u32::MAX),
            u32::try_from(cases).unwrap_or(u32::MAX),
        )
    }

    /// Whether a report's suite metadata matches the current store traits, suite version, and
    /// registry-derived group and case counts for `self`.
    #[must_use]
    pub fn suite_matches(self, suite: CertifiedSuite) -> bool {
        let (expected_groups, expected_cases) = self.expected_suite_counts();
        suite.store_traits == crate::STORE_TRAITS_VERSION
            && suite.suite_version == SUITE_VERSION
            && suite.groups == expected_groups
            && suite.cases == expected_cases
    }
}

/// The backend a report certifies (`backend`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertifiedBackend {
    /// Its kind.
    pub kind: BackendKind,
    /// Its crate.
    #[serde(rename = "crate")]
    pub crate_name: String,
    /// Its crate's version.
    pub crate_version: String,
    /// Its own schema version.
    pub schema: u32,
}

/// What ran (`suite`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CertifiedSuite {
    /// [`crate::STORE_TRAITS_VERSION`].
    pub store_traits: u32,
    /// [`SUITE_VERSION`].
    pub suite_version: u32,
    /// How many groups the suite has ([`GROUP_NAMES`]).
    pub groups: u32,
    /// How many cases the suite has, counted from its own registry ([`suite_cases`]), never
    /// typed by hand; a run that certifies reported each of them once.
    pub cases: u32,
}

/// One case that failed or was skipped, or a group that did not run (`case` is then `*`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CertificationCase {
    /// The group.
    pub group: String,
    /// The case.
    pub case: String,
    /// Why.
    pub message: String,
}

/// Section 2.4's report, every field but its `mac`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Certification {
    /// [`CERTIFICATION_REPORT_VERSION`].
    pub version: u32,
    /// Whether this report certifies space stores only (`space`) or space and host-state stores
    /// (`full`, D235).
    pub scope: CertificationScope,
    /// The backend.
    pub backend: CertifiedBackend,
    /// Its database server, `None` for a backend with none (embedded).
    pub server: Option<ServerInfo>,
    /// The role the suite ran as: always `runtime` (D141).
    pub role: &'static str,
    /// What ran.
    pub suite: CertifiedSuite,
    /// `passed` only when `failures` and `skipped` are both empty, otherwise `failed`.
    pub outcome: &'static str,
    /// The cases that failed, and the groups that did not run.
    pub failures: Vec<CertificationCase>,
    /// The cases that were skipped.
    pub skipped: Vec<CertificationCase>,
    /// When, in UTC to the millisecond.
    pub at: String,
}

impl Certification {
    /// Whether the backend is certified for its own [`Self::scope`]: nothing failed, nothing was
    /// skipped.
    #[must_use]
    pub fn passed(&self) -> bool {
        self.outcome == "passed"
    }

    /// Whether this report passed with current suite metadata matching its scope, and its
    /// [`Self::scope`] satisfies `required` (a `Space` report never satisfies `Full`, such as
    /// `deployment.state`).
    #[must_use]
    pub fn satisfies(&self, required: CertificationScope) -> bool {
        self.version == CERTIFICATION_REPORT_VERSION
            && self.role == "runtime"
            && self.passed()
            && self.failures.is_empty()
            && self.skipped.is_empty()
            && self.scope.satisfies(required)
            && self.scope.suite_matches(self.suite)
    }

    /// The report without its `mac`, as JSON.
    #[must_use]
    pub fn unsigned(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    /// What the `mac` covers: the canonical JSON of every other field (section 2.3).
    #[must_use]
    pub fn signing_input(&self) -> String {
        canonical_json(&self.unsigned())
    }

    /// The whole `certification.v1.json` report, its `mac` an HMAC-SHA256 of
    /// [`Self::signing_input`] under `attest_key`.
    #[must_use]
    pub fn sign(&self, attest_key: &[u8]) -> Value {
        let mut report = self.unsigned();
        // HMAC takes a key of any length.
        let mac = <Hmac<Sha256> as KeyInit>::new_from_slice(attest_key).map(|mut mac| {
            mac.update(self.signing_input().as_bytes());
            mac.finalize().into_bytes()
        });
        if let (Value::Object(fields), Ok(bytes)) = (&mut report, mac) {
            let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
            fields.insert(
                "mac".to_owned(),
                Value::String(format!("hmac-sha256:{hex}")),
            );
        }
        report
    }
    /// Verify a signed `certification.v1.json` report's `mac` under `attest_key`, its passing
    /// outcome (empty `failures` and `skipped`), and that its `scope` satisfies `required`
    /// (`"space"` never satisfies [`CertificationScope::Full`]).
    #[must_use]
    pub fn verify_signed_for_scope(
        report: &Value,
        attest_key: &[u8],
        required: CertificationScope,
    ) -> bool {
        let Some(obj) = report.as_object() else {
            return false;
        };
        if obj.get("version").and_then(Value::as_u64)
            != Some(u64::from(CERTIFICATION_REPORT_VERSION))
            || obj.get("role").and_then(Value::as_str) != Some("runtime")
            || obj.get("outcome").and_then(Value::as_str) != Some("passed")
        {
            return false;
        }
        if !obj
            .get("failures")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
            || !obj
                .get("skipped")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty)
        {
            return false;
        }
        let Some(scope) = obj
            .get("scope")
            .and_then(Value::as_str)
            .and_then(|s| match s {
                "space" => Some(CertificationScope::Space),
                "full" => Some(CertificationScope::Full),
                _ => None,
            })
        else {
            return false;
        };
        if !scope.satisfies(required) {
            return false;
        }
        let Some(suite_val) = obj.get("suite").filter(|v| v.is_object()) else {
            return false;
        };
        let Ok(suite) = serde_json::from_value::<CertifiedSuite>(suite_val.clone()) else {
            return false;
        };
        if !scope.suite_matches(suite) {
            return false;
        }
        let Some(mac_hex) = obj
            .get("mac")
            .and_then(Value::as_str)
            .and_then(|s| s.strip_prefix("hmac-sha256:"))
        else {
            return false;
        };
        if mac_hex.len() != 64
            || !mac_hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return false;
        }
        let mut mac_bytes = [0u8; 32];
        let (pairs, rem) = mac_hex.as_bytes().as_chunks::<2>();
        if !rem.is_empty() {
            return false;
        }
        for (idx, chunk) in pairs.iter().enumerate() {
            let Ok(pair) = std::str::from_utf8(chunk) else {
                return false;
            };
            let Ok(byte) = u8::from_str_radix(pair, 16) else {
                return false;
            };
            mac_bytes[idx] = byte;
        }
        let mut unsigned = obj.clone();
        unsigned.remove("mac");
        let input = canonical_json(&Value::Object(unsigned));
        let Ok(mut verifier) = <Hmac<Sha256> as KeyInit>::new_from_slice(attest_key) else {
            return false;
        };
        verifier.update(input.as_bytes());
        verifier.verify_slice(&mac_bytes).is_ok()
    }
}

impl Report {
    /// Why this run does not certify a backend at [`CertificationScope::Full`]: each group or
    /// case of [`suite_cases`] that did not run exactly once, each case that is not the suite's,
    /// each failed case and each skipped one, as `group::case: why`. Empty when it certifies.
    #[must_use]
    pub fn uncertified(&self) -> Vec<String> {
        self.uncertified_for(CertificationScope::Full)
    }

    /// Why this run does not certify a backend at `scope` (`Space`: all 30 space groups; `Full`:
    /// all 38 groups including `state_*`). Empty when it certifies for `scope`.
    #[must_use]
    pub fn uncertified_for(&self, scope: CertificationScope) -> Vec<String> {
        let (failures, skipped) = self.certification_cases(scope);
        failures
            .iter()
            .chain(&skipped)
            .map(|c| format!("{}::{}: {}", c.group, c.case, c.message))
            .collect()
    }

    fn certification_cases(
        &self,
        scope: CertificationScope,
    ) -> (Vec<CertificationCase>, Vec<CertificationCase>) {
        let entry = |group: &str, case: &str, message: &str| CertificationCase {
            group: group.to_owned(),
            case: case.to_owned(),
            message: message.to_owned(),
        };
        let mut failures = Vec::new();
        let mut skipped = Vec::new();
        let expected = match scope {
            CertificationScope::Space => space_suite_cases(),
            CertificationScope::Full => suite_cases(),
        };
        // Every registered case for `scope` exactly once, and nothing else: a run that left a
        // group or a case out, ran an out-of-scope group, or reported one twice certifies nothing.
        for (group, cases) in &expected {
            let Some(ran) = self.group(group) else {
                failures.push(entry(group, "*", "the group did not run"));
                continue;
            };
            for case in cases {
                let times = ran.cases.iter().filter(|c| c.name == *case).count();
                if times != 1 {
                    failures.push(entry(group, case, &format!("the case ran {times} times")));
                }
            }
        }
        for (n, group) in self.groups.iter().enumerate() {
            if self.groups[..n].iter().any(|g| g.name == group.name) {
                failures.push(entry(group.name, "*", "the group ran twice"));
                continue;
            }
            let known = expected.iter().find(|(name, _)| *name == group.name);
            if known.is_none() {
                failures.push(entry(
                    group.name,
                    "*",
                    "not a group of the certification scope",
                ));
                continue;
            }
            for case in &group.cases {
                if !known.is_some_and(|(_, cases)| cases.contains(&case.name)) {
                    failures.push(entry(group.name, case.name, "not a case of the suite"));
                    continue;
                }
                match &case.outcome {
                    Outcome::Passed => {}
                    Outcome::Failed(why) => failures.push(entry(group.name, case.name, why)),
                    Outcome::Skipped(why) => skipped.push(entry(group.name, case.name, why)),
                }
            }
        }
        (failures, skipped)
    }

    /// Section 2.4's report of this run against `backend` at `scope` (`Space` or `Full`), at
    /// `at_ms`: `passed` only when every case of `scope` ran once and none failed or was skipped.
    #[must_use]
    pub fn certification_for(
        &self,
        scope: CertificationScope,
        backend: &BackendDescriptor,
        at_ms: Millis,
    ) -> Certification {
        let (failures, skipped) = self.certification_cases(scope);
        let outcome = if failures.is_empty() && skipped.is_empty() {
            "passed"
        } else {
            "failed"
        };
        let (groups, cases) = scope.expected_suite_counts();
        Certification {
            version: CERTIFICATION_REPORT_VERSION,
            scope,
            backend: CertifiedBackend {
                kind: backend.kind,
                crate_name: backend.crate_name.clone(),
                crate_version: backend.crate_version.clone(),
                schema: backend.schema_version,
            },
            server: backend.server.clone(),
            role: "runtime",
            suite: CertifiedSuite {
                store_traits: crate::STORE_TRAITS_VERSION,
                suite_version: SUITE_VERSION,
                groups,
                cases,
            },
            outcome,
            failures,
            skipped,
            at: format_instant(at_ms),
        }
    }

    /// Section 2.4's [`CertificationScope::Full`] report of this run against `backend`, at
    /// `at_ms`: `passed` only when every case of [`suite_cases`] ran once and none failed or was
    /// skipped.
    #[must_use]
    pub fn certification(&self, backend: &BackendDescriptor, at_ms: Millis) -> Certification {
        self.certification_for(CertificationScope::Full, backend, at_ms)
    }

    /// Section 2.4's [`CertificationScope::Space`] report of this run against `backend`, at
    /// `at_ms`: `passed` only when every case of [`space_suite_cases`] (30 space groups) ran once
    /// and none failed or was skipped.
    #[must_use]
    pub fn space_certification(&self, backend: &BackendDescriptor, at_ms: Millis) -> Certification {
        self.certification_for(CertificationScope::Space, backend, at_ms)
    }

    /// Panic unless this run certifies `backend` at [`CertificationScope::Full`] (all 38 groups;
    /// every case ran once; no failure, no skip), and answer its report, at `at_ms`, for the
    /// caller to [`Certification::sign`].
    ///
    /// # Panics
    /// When a group did not run, or a case failed or was skipped.
    pub fn assert_certified(&self, backend: &BackendDescriptor, at_ms: Millis) -> Certification {
        let problems = self.uncertified_for(CertificationScope::Full);
        assert!(
            problems.is_empty(),
            "not certified (full scope) for store traits version {}:\n{}",
            crate::STORE_TRAITS_VERSION,
            problems.join("\n")
        );
        self.certification(backend, at_ms)
    }

    /// Panic unless this run certifies `backend` at [`CertificationScope::Space`] (all 30 space
    /// groups; every case ran once; no failure, no skip), and answer its report, at `at_ms`, for
    /// the caller to [`Certification::sign`]. A `Space` report never satisfies a `Full` /
    /// host-state check.
    ///
    /// # Panics
    /// When a space group did not run, an unexpected group ran, or a case failed or was skipped.
    pub fn assert_space_certified(
        &self,
        backend: &BackendDescriptor,
        at_ms: Millis,
    ) -> Certification {
        let problems = self.uncertified_for(CertificationScope::Space);
        assert!(
            problems.is_empty(),
            "not certified (space scope) for store traits version {}:\n{}",
            crate::STORE_TRAITS_VERSION,
            problems.join("\n")
        );
        self.space_certification(backend, at_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{CaseReport, GroupReport};
    use super::*;

    fn embedded() -> BackendDescriptor {
        BackendDescriptor {
            kind: BackendKind::Embedded,
            crate_name: "umbel-store-embedded".to_owned(),
            crate_version: "0.1.0".to_owned(),
            schema_version: 3,
            server: None,
            has_epochs: false,
        }
    }

    /// A run reporting every case of the suite with `outcome`.
    fn whole(outcome: &Outcome) -> Report {
        Report {
            groups: suite_cases()
                .into_iter()
                .map(|(name, cases)| GroupReport {
                    name,
                    cases: cases
                        .into_iter()
                        .map(|name| CaseReport {
                            name,
                            outcome: outcome.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }

    #[test]
    fn a_whole_clean_run_certifies_and_signs() {
        let report = whole(&Outcome::Passed);
        let cert = report.assert_certified(&embedded(), 1_795_946_400_000);
        assert!(cert.passed());
        assert_eq!(cert.suite.groups, 38);
        let cases: usize = suite_cases().iter().map(|(_, c)| c.len()).sum();
        assert_eq!(cert.suite.cases as usize, cases);
        assert_eq!(GROUP_NAMES.len(), suite_cases().len());
        assert_eq!(cert.at, "2026-11-29T10:00:00.000Z");
        let signed = cert.sign(b"attest");
        let mac = signed["mac"].as_str().unwrap_or_default();
        assert!(
            mac.starts_with("hmac-sha256:") && mac.len() == 12 + 64,
            "{mac}"
        );
        assert_eq!(signed["backend"]["crate"], "umbel-store-embedded");
        assert!(signed["server"].is_null());
        // Another key, another mac; the same key, the same.
        assert_ne!(cert.sign(b"other")["mac"], signed["mac"]);
        assert_eq!(cert.sign(b"attest")["mac"], signed["mac"]);
    }

    #[test]
    fn a_skip_a_failure_or_a_missing_group_does_not_certify() {
        let skipped = whole(&Outcome::Skipped("no spawn_writer".to_owned()));
        assert_eq!(skipped.uncertified().len(), skipped.cases());
        assert_eq!(skipped.certification(&embedded(), 0).outcome, "failed");
        let mut missing = whole(&Outcome::Passed);
        missing.groups.retain(|g| g.name != "rotation");
        let cert = missing.certification(&embedded(), 0);
        assert_eq!(cert.outcome, "failed");
        assert_eq!(cert.failures.len(), 1);
        assert_eq!(cert.failures[0].group, "rotation");
        // Each group with a single invented case, or with no case: neither certifies.
        let invented = Report {
            groups: GROUP_NAMES
                .iter()
                .map(|name| GroupReport {
                    name,
                    cases: vec![CaseReport {
                        name: "a_case",
                        outcome: Outcome::Passed,
                    }],
                })
                .collect(),
        };
        assert!(!invented.uncertified().is_empty());
        let empty = Report {
            groups: GROUP_NAMES
                .iter()
                .map(|name| GroupReport {
                    name,
                    cases: Vec::new(),
                })
                .collect(),
        };
        assert_eq!(empty.certification(&embedded(), 0).outcome, "failed");
        let mut twice = whole(&Outcome::Passed);
        let again = twice.groups[0].cases[0].clone();
        twice.groups[0].cases.push(again);
        assert_eq!(twice.certification(&embedded(), 0).outcome, "failed");
        // A group reported twice, or one the suite does not have, even empty.
        let mut repeated = whole(&Outcome::Passed);
        let first = repeated.groups[0].clone();
        repeated.groups.push(first);
        assert_eq!(repeated.certification(&embedded(), 0).outcome, "failed");
        let mut unknown = whole(&Outcome::Passed);
        unknown.groups.push(GroupReport {
            name: "not_a_group",
            cases: Vec::new(),
        });
        assert_eq!(unknown.certification(&embedded(), 0).outcome, "failed");
        let failed = whole(&Outcome::Failed("leak".to_owned()));
        assert!(
            std::panic::catch_unwind(|| failed.assert_certified(&embedded(), 0)).is_err(),
            "a failure does not certify"
        );
    }

    fn whole_space(outcome: &Outcome) -> Report {
        Report {
            groups: space_suite_cases()
                .into_iter()
                .map(|(name, cases)| GroupReport {
                    name,
                    cases: cases
                        .into_iter()
                        .map(|name| CaseReport {
                            name,
                            outcome: outcome.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }

    #[test]
    fn space_scope_certifies_space_only_and_never_satisfies_state_check() {
        let space_report = whole_space(&Outcome::Passed);
        let cert = space_report.assert_space_certified(&embedded(), 1_795_946_400_000);
        assert!(cert.passed());
        assert_eq!(cert.scope, CertificationScope::Space);
        assert_eq!(cert.suite.groups, 30);
        let expected_cases: usize = space_suite_cases().iter().map(|(_, c)| c.len()).sum();
        assert_eq!(cert.suite.cases as usize, expected_cases);
        assert_eq!(SPACE_GROUP_NAMES.len(), space_suite_cases().len());
        // A Space report satisfies Space, never Full (deployment.state).
        assert!(cert.satisfies(CertificationScope::Space));
        assert!(!cert.satisfies(CertificationScope::Full));
        // Full assert_certified rejects a space-only report because the 8 state_* groups did not run.
        assert!(
            std::panic::catch_unwind(|| space_report.assert_certified(&embedded(), 0)).is_err(),
            "space-only run must not pass full assert_certified"
        );
        // Signed JSON verifies for Space, never for Full, and tampering scope breaks MAC.
        let key = b"attest";
        let signed = cert.sign(key);
        assert_eq!(signed["scope"], "space");
        assert!(Certification::verify_signed_for_scope(
            &signed,
            key,
            CertificationScope::Space
        ));
        assert!(!Certification::verify_signed_for_scope(
            &signed,
            key,
            CertificationScope::Full
        ));
        let mut tampered = signed.clone();
        tampered["scope"] = Value::String("full".to_owned());
        assert!(!Certification::verify_signed_for_scope(
            &tampered,
            key,
            CertificationScope::Full
        ));
        assert!(!Certification::verify_signed_for_scope(
            &tampered,
            key,
            CertificationScope::Space
        ));
        // A Full report satisfies both Space and Full.
        let full_cert = whole(&Outcome::Passed).assert_certified(&embedded(), 1_795_946_400_000);
        assert_eq!(full_cert.scope, CertificationScope::Full);
        assert!(full_cert.satisfies(CertificationScope::Space));
        assert!(full_cert.satisfies(CertificationScope::Full));
        let full_signed = full_cert.sign(key);
        assert!(Certification::verify_signed_for_scope(
            &full_signed,
            key,
            CertificationScope::Space
        ));
        assert!(Certification::verify_signed_for_scope(
            &full_signed,
            key,
            CertificationScope::Full
        ));
        // A failed Full report satisfies neither scope.
        let failed_full = whole(&Outcome::Failed("boom".to_owned())).certification(&embedded(), 0);
        assert!(!failed_full.satisfies(CertificationScope::Space));
        assert!(!failed_full.satisfies(CertificationScope::Full));
        assert!(!Certification::verify_signed_for_scope(
            &failed_full.sign(key),
            key,
            CertificationScope::Space
        ));
        // A skipped space case or extra out-of-scope group fails space certification.
        let skipped_space = whole_space(&Outcome::Skipped("missing".to_owned()));
        assert_eq!(
            skipped_space.space_certification(&embedded(), 0).outcome,
            "failed"
        );
        assert!(
            std::panic::catch_unwind(|| skipped_space.assert_space_certified(&embedded(), 0))
                .is_err()
        );
        // A run_all-style report with skipped state_* groups must not pass assert_space_certified.
        let mut with_skipped_state = whole_space(&Outcome::Passed);
        with_skipped_state.groups.push(GroupReport {
            name: "state_events",
            cases: vec![CaseReport {
                name: "x",
                outcome: Outcome::Skipped("no state".to_owned()),
            }],
        });
        assert!(
            std::panic::catch_unwind(|| with_skipped_state.assert_space_certified(&embedded(), 0))
                .is_err()
        );
        // A signed `full` report carrying space-only suite counts (30/215) is rejected by both
        // `satisfies` and `verify_signed_for_scope`.
        let mut forged_full = cert.clone();
        forged_full.scope = CertificationScope::Full;
        assert!(!forged_full.satisfies(CertificationScope::Full));
        assert!(!forged_full.satisfies(CertificationScope::Space));
        let forged_full_signed = forged_full.sign(key);
        assert!(!Certification::verify_signed_for_scope(
            &forged_full_signed,
            key,
            CertificationScope::Full
        ));
        assert!(!Certification::verify_signed_for_scope(
            &forged_full_signed,
            key,
            CertificationScope::Space
        ));
        // Stale storeTraits or suiteVersion signed with the valid key is also rejected.
        let mut stale_traits = full_cert.clone();
        stale_traits.suite.store_traits = crate::STORE_TRAITS_VERSION - 1;
        assert!(!stale_traits.satisfies(CertificationScope::Full));
        assert!(!Certification::verify_signed_for_scope(
            &stale_traits.sign(key),
            key,
            CertificationScope::Full
        ));
        let mut stale_suite = full_cert.clone();
        stale_suite.suite.suite_version = SUITE_VERSION - 1;
        assert!(!stale_suite.satisfies(CertificationScope::Full));
        assert!(!Certification::verify_signed_for_scope(
            &stale_suite.sign(key),
            key,
            CertificationScope::Full
        ));
        // Wrong version or role signed with the valid key is rejected.
        let mut wrong_version = full_cert.clone();
        wrong_version.version = CERTIFICATION_REPORT_VERSION + 1;
        assert!(!wrong_version.satisfies(CertificationScope::Full));
        assert!(!Certification::verify_signed_for_scope(
            &wrong_version.sign(key),
            key,
            CertificationScope::Full
        ));
        let mut wrong_role = full_cert;
        wrong_role.role = "admin";
        assert!(!wrong_role.satisfies(CertificationScope::Full));
        assert!(!Certification::verify_signed_for_scope(
            &wrong_role.sign(key),
            key,
            CertificationScope::Full
        ));
        // Uppercase hex in `mac` violates `certification.v1.json`'s `[0-9a-f]{64}` pattern and
        // must be rejected even when the decoded bytes match.
        let mut upper_mac = full_signed.clone();
        let orig_mac = full_signed["mac"].as_str().expect("mac string");
        let hex_part = orig_mac.strip_prefix("hmac-sha256:").expect("mac prefix");
        let upper_hex = hex_part.to_ascii_uppercase();
        assert_ne!(upper_hex, hex_part, "test MAC must contain hex letters");
        upper_mac["mac"] = Value::String(format!("hmac-sha256:{upper_hex}"));
        assert!(!Certification::verify_signed_for_scope(
            &upper_mac,
            key,
            CertificationScope::Full
        ));

        // Wire-format shapes that `serde_json` accepts for enums/structs (`{"full": null}` and
        // `[4, 4, 38, 246]`) violate `certification.v1.json` and must be rejected even with a
        // valid MAC computed over those values.
        let sign_raw = |mut doc: Value| -> Value {
            doc.as_object_mut().expect("object").remove("mac");
            let input = canonical_json(&doc);
            let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("hmac key");
            mac.update(input.as_bytes());
            let hex: String = mac
                .finalize()
                .into_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            doc.as_object_mut().expect("object").insert(
                "mac".to_owned(),
                Value::String(format!("hmac-sha256:{hex}")),
            );
            doc
        };
        let mut obj_scope = full_signed.clone();
        obj_scope["scope"] = serde_json::json!({ "full": null });
        let obj_scope = sign_raw(obj_scope);
        assert!(!Certification::verify_signed_for_scope(
            &obj_scope,
            key,
            CertificationScope::Full
        ));
        assert!(!Certification::verify_signed_for_scope(
            &obj_scope,
            key,
            CertificationScope::Space
        ));
        let (full_groups, full_cases) = CertificationScope::Full.expected_suite_counts();
        let mut seq_suite = full_signed;
        seq_suite["suite"] = serde_json::json!([
            crate::STORE_TRAITS_VERSION,
            SUITE_VERSION,
            full_groups,
            full_cases
        ]);
        let seq_suite = sign_raw(seq_suite);
        assert!(!Certification::verify_signed_for_scope(
            &seq_suite,
            key,
            CertificationScope::Full
        ));
        assert!(!Certification::verify_signed_for_scope(
            &seq_suite,
            key,
            CertificationScope::Space
        ));
    }

    #[test]
    fn pre_expect_rev_signed_certificate_is_rejected_by_expanded_suite_counts() {
        let mut key = Vec::with_capacity(32);
        for i in 0u64..4 {
            let word = std::hash::BuildHasher::hash_one(
                &std::collections::hash_map::RandomState::new(),
                i,
            );
            key.extend_from_slice(&word.to_le_bytes());
        }
        let mut space_cert =
            whole_space(&Outcome::Passed).assert_space_certified(&embedded(), 1_795_946_400_000);
        // Pre-#3776 space suite had 30 groups / 212 cases before dedicated Expect::Rev cases.
        space_cert.suite.cases = 212;
        assert!(!space_cert.satisfies(CertificationScope::Space));
        assert!(!Certification::verify_signed_for_scope(
            &space_cert.sign(&key),
            &key,
            CertificationScope::Space
        ));

        let mut full_cert =
            whole(&Outcome::Passed).assert_certified(&embedded(), 1_795_946_400_000);
        // Pre-#3776 full suite had 38 groups / 246 cases before dedicated Expect::Rev cases.
        full_cert.suite.cases = 246;
        assert!(!full_cert.satisfies(CertificationScope::Full));
        assert!(!Certification::verify_signed_for_scope(
            &full_cert.sign(&key),
            &key,
            CertificationScope::Full
        ));
    }
}
