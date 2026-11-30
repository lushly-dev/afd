//! Certification (phase 6 specification, sections 2.4 and 3.3; D134, D141): a backend kind is
//! certified for store traits version 4 when suite version 4 runs whole against it with no
//! failure and no skip. [`Report::assert_certified`] holds a run to that and builds the
//! `certification.v1.json` report; [`Certification::sign`] adds its `mac` under the key the host
//! attests with (the keyring's `attest` key, section 4.7).

use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use serde_json::Value;
use sha2::Sha256;

use super::{GROUP_NAMES, Outcome, Report, SUITE_VERSION, suite_cases};
use crate::backend::{BackendDescriptor, BackendKind, ServerInfo};
use crate::canonical::canonical_json;
use crate::memory::{Millis, format_instant};

/// The report's own version (`certification.v1.json`).
pub const CERTIFICATION_REPORT_VERSION: u32 = 1;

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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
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
    /// Whether the backend is certified: nothing failed, nothing was skipped.
    #[must_use]
    pub fn passed(&self) -> bool {
        self.outcome == "passed"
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
}

impl Report {
    /// Why this run does not certify a backend: each group or case of [`suite_cases`] that did
    /// not run exactly once, each case that is not the suite's, each failed case and each skipped
    /// one, as `group::case: why`. Empty when it certifies.
    #[must_use]
    pub fn uncertified(&self) -> Vec<String> {
        let (failures, skipped) = self.certification_cases();
        failures
            .iter()
            .chain(&skipped)
            .map(|c| format!("{}::{}: {}", c.group, c.case, c.message))
            .collect()
    }

    fn certification_cases(&self) -> (Vec<CertificationCase>, Vec<CertificationCase>) {
        let entry = |group: &str, case: &str, message: &str| CertificationCase {
            group: group.to_owned(),
            case: case.to_owned(),
            message: message.to_owned(),
        };
        let mut failures = Vec::new();
        let mut skipped = Vec::new();
        let expected = suite_cases();
        // Every registered case exactly once, and nothing else: a run that left a group or a
        // case out, or reported one twice, certifies nothing.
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
                failures.push(entry(group.name, "*", "not a group of the suite"));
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

    /// Section 2.4's report of this run against `backend`, at `at_ms`: `passed` only when every
    /// case of [`suite_cases`] ran once and none failed or was skipped.
    #[must_use]
    pub fn certification(&self, backend: &BackendDescriptor, at_ms: Millis) -> Certification {
        let (failures, skipped) = self.certification_cases();
        let outcome = if failures.is_empty() && skipped.is_empty() {
            "passed"
        } else {
            "failed"
        };
        Certification {
            version: CERTIFICATION_REPORT_VERSION,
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
                groups: u32::try_from(GROUP_NAMES.len()).unwrap_or(u32::MAX),
                cases: u32::try_from(suite_cases().iter().map(|(_, c)| c.len()).sum::<usize>())
                    .unwrap_or(u32::MAX),
            },
            outcome,
            failures,
            skipped,
            at: format_instant(at_ms),
        }
    }

    /// Panic unless this run certifies `backend` (every case ran once; no failure, no skip), and
    /// answer its report, at `at_ms`, for the caller to [`Certification::sign`].
    ///
    /// # Panics
    /// When a group did not run, or a case failed or was skipped.
    pub fn assert_certified(&self, backend: &BackendDescriptor, at_ms: Millis) -> Certification {
        let problems = self.uncertified();
        assert!(
            problems.is_empty(),
            "not certified for store traits version {}:\n{}",
            crate::STORE_TRAITS_VERSION,
            problems.join("\n")
        );
        self.certification(backend, at_ms)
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
}
