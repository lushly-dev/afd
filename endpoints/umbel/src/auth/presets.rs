//! Provider presets (the auth profiles specification, section 7; D186, amended by D203): named
//! sets of defaults for an issuer, the person logins at it and `[auth]`, as data.
//!
//! `preset` on an issuer (configuration version 9) names one. A preset fills only the keys the
//! file leaves out and never a deployer's value such as `issuer` or `audience`; it applies to the
//! issuer, to every person login whose `issuer` is that issuer, and, for `entra`, to
//! `[auth] scope_qualifier`. It never changes `[auth] max_token_lifetime_s` (D203). The
//! configuration reader (`crate::workspace::auth_profiles`) applies it at open and records each key it
//! filled, which the doctor prints (7.4, step U4). No preset is the default: only the absence of
//! one is the behaviour before version 9. Both presets are provisional until confirmed against a
//! real deployment (7.3).

use crate::workspace::{
    AcrClaim, AssuranceRule, ClaimsSupportedCheck, ClientIdClaim, ScopeClaim, TokenIdClaim,
    TokenType,
};

/// A provider preset: an issuer's `preset`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Preset {
    /// Better Auth 1.8 or later with its JWT and OAuth provider plugins: today's claim and
    /// assurance rules, the suggested preset.
    BetterAuth,
    /// Microsoft Entra ID, a single tenant, version 2 tokens: an explicit loosening, whose logins
    /// are `declared`.
    Entra,
}

impl Preset {
    /// Every preset, in the order the specification lists them.
    pub const ALL: [Self; 2] = [Self::BetterAuth, Self::Entra];

    /// The configuration spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BetterAuth => "better-auth",
            Self::Entra => "entra",
        }
    }

    /// The preset spelled `text`, if any.
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|preset| preset.as_str() == text)
    }

    /// `"better-auth"` or `"entra"`, for a message.
    pub fn listed() -> String {
        let quoted: Vec<String> = Self::ALL
            .iter()
            .map(|preset| format!("\"{}\"", preset.as_str()))
            .collect();
        quoted.join(" or ")
    }

    /// Its defaults (7.2).
    pub fn defaults(self) -> &'static PresetDefaults {
        match self {
            Self::BetterAuth => &BETTER_AUTH,
            Self::Entra => &ENTRA,
        }
    }
}

/// The values a preset fills (7.2's table), each where the file leaves the key out.
#[derive(Debug)]
#[non_exhaustive]
pub struct PresetDefaults {
    /// The issuer's `algorithms`.
    pub algorithms: &'static [&'static str],
    /// The issuer's `subject_claim`.
    pub subject_claim: &'static str,
    /// The issuer's `token_types`.
    pub token_types: &'static [TokenType],
    /// Whether the issuer must set `audience` (it is never filled: it is the deployer's).
    pub audience_required: bool,
    /// The issuer's `token_id_claim`.
    pub token_id_claim: TokenIdClaim,
    /// The issuer's `client_id_claim`.
    pub client_id_claim: ClientIdClaim,
    /// The issuer's `scope_claims`.
    pub scope_claims: &'static [ScopeClaim],
    /// The issuer's `services`, as `{ claim = { name, value } }`, or none.
    pub services_claim: Option<(&'static str, &'static str)>,
    /// Whether `[auth] scope_qualifier` defaults to `http.public_url` followed by `/` when an
    /// issuer of access tokens has this preset.
    pub qualifies_scopes: bool,
    /// The person login's `scopes`.
    pub person_scopes: &'static [&'static str],
    /// The person login's `subject_claim`.
    pub person_subject_claim: &'static str,
    /// The person login's `claims_supported_check`.
    pub person_claims_supported_check: ClaimsSupportedCheck,
    /// The person login's rules, when the file sets none of `acr_values`, `uv_amr` and
    /// `assurance`.
    pub person_rules: PresetRules,
    /// Whether the preset is provisional (7.3): not yet confirmed against a real deployment.
    pub provisional: bool,
    /// What `auth.provider` warns while the preset is provisional (7.3).
    pub provisional_warning: &'static str,
    /// The provider's name, for the doctor's checklist.
    pub provider: &'static str,
    /// The provider-side settings Umbel cannot see, which `auth.provider` notes as a checklist
    /// (7.4).
    pub checklist: &'static [&'static str],
}

/// The rules a preset gives a person login that sets none (7.2).
#[derive(Debug)]
pub enum PresetRules {
    /// The standard rule with these `acr_values` and `uv_amr`.
    Standard {
        /// The classes.
        acr_values: &'static [&'static str],
        /// The user-verification methods.
        uv_amr: &'static [&'static str],
    },
    /// These declared rules, in order.
    Declared(&'static [PresetRule]),
}

/// A declared rule a preset fills (6.1).
#[derive(Debug)]
#[non_exhaustive]
pub struct PresetRule {
    /// Its name.
    pub name: &'static str,
    /// The claim its classes are read from.
    pub acr_claim: AcrClaim,
    /// Its classes.
    pub acr_values: &'static [&'static str],
    /// Methods `amr` must hold every one of.
    pub amr_all: &'static [&'static str],
    /// Methods `amr` must hold one of, when not empty.
    pub amr_any: &'static [&'static str],
}

impl PresetRule {
    /// The rule as configuration holds it.
    pub fn to_rule(&self) -> AssuranceRule {
        let owned = |values: &[&str]| values.iter().map(|v| (*v).to_owned()).collect();
        AssuranceRule {
            name: self.name.to_owned(),
            acr_claim: self.acr_claim,
            acr_values: owned(self.acr_values),
            amr_all: owned(self.amr_all),
            amr_any: owned(self.amr_any),
        }
    }
}

/// `better-auth` (7.2): today's rules, with EdDSA (the JWT plugin's default) and D181's passkey
/// login.
static BETTER_AUTH: PresetDefaults = PresetDefaults {
    algorithms: &["EdDSA"],
    subject_claim: "sub",
    token_types: &[TokenType::AtJwt],
    audience_required: false,
    token_id_claim: TokenIdClaim::Jti,
    client_id_claim: ClientIdClaim::ClientId,
    scope_claims: &[ScopeClaim::Scope],
    services_claim: None,
    qualifies_scopes: false,
    person_scopes: &["openid"],
    person_subject_claim: "sub",
    person_claims_supported_check: ClaimsSupportedCheck::Fail,
    person_rules: PresetRules::Standard {
        acr_values: &["phr"],
        uv_amr: &["mfa"],
    },
    provisional: true,
    provisional_warning: "preset better-auth is provisional: passkey acr and amr claims are not yet confirmed against a released Better Auth 1.8+ deployment",
    provider: "Better Auth",
    checklist: &[
        "version 1.8 or later, whose `authenticationContext` reports `acr` and `amr`",
        "the `jwt()` plugin on and `disableJwtPlugin` unset, so access tokens are JWTs",
        "a `resources` entry for `http.public_url` whose `allowedScopes` are the Umbel scopes, without `openid`, so `aud` has one value",
        "`authenticationContext.acrValuesSupported` listing `phr`, and `resolve` returning `phr` with `amr` `[\"mfa\"]` only for a passkey sign-in whose user verification was checked",
        "the passkey plugin with `authenticatorSelection.userVerification = \"required\"`",
        "`advertisedMetadata.claims_supported` listing `acr`, `amr` and `auth_time`",
        "`pairwiseSecret` unset, so `sub` is public",
        "the person-page client registered as a confidential client with the page's redirect URI",
    ],
};

/// `entra` (7.2): version 2 access tokens typed `JWT` with a GUID audience, `uti`, `azp`, `scp`
/// and `roles`, app-only tokens marked by `idtyp = "app"`, `oid` as the subject, and two
/// declared rules reading `acrs` (an authentication context, `c1`) with a passkey's or Windows
/// Hello's `amr`. Entra's discovery omits `amr` from `claims_supported`, so the check warns.
static ENTRA: PresetDefaults = PresetDefaults {
    algorithms: &["RS256"],
    subject_claim: "oid",
    token_types: &[TokenType::Jwt],
    audience_required: true,
    token_id_claim: TokenIdClaim::Uti,
    client_id_claim: ClientIdClaim::Azp,
    scope_claims: &[ScopeClaim::Scp, ScopeClaim::Roles],
    services_claim: Some(("idtyp", "app")),
    qualifies_scopes: true,
    person_scopes: &["openid", "profile"],
    person_subject_claim: "oid",
    person_claims_supported_check: ClaimsSupportedCheck::Warn,
    person_rules: PresetRules::Declared(&[
        PresetRule {
            name: "entra-passkey",
            acr_claim: AcrClaim::Acrs,
            acr_values: &["c1"],
            amr_all: &["fido", "mfa"],
            amr_any: &[],
        },
        PresetRule {
            name: "entra-hello",
            acr_claim: AcrClaim::Acrs,
            acr_values: &["c1"],
            amr_all: &["hwk", "ngcmfa", "mfa"],
            amr_any: &[],
        },
    ]),
    provisional: true,
    provisional_warning: "preset entra is provisional: section 9 of the auth profiles specification lists what is not yet confirmed against a real tenant",
    provider: "Microsoft Entra ID",
    checklist: &[
        "the API app registration: `requestedAccessTokenVersion = 2`; Application ID URI equal to `http.public_url`, with no trailing slash and a verified domain; one exposed scope per Umbel scope; the optional claim `idtyp`",
        "the person-login app: a separate registration (3.2); optional claims `auth_time` and `amr`",
        "a Conditional Access authentication context (`c1` by default) whose policy requires the built-in Phishing-resistant MFA strength, with sign-in frequency \"every time\"",
        "passkeys (FIDO2) enabled with user verification required",
        "the API app has no redirect URIs, so no ID token is issued to it (2.1, rule 7)",
        "MCP clients pre-registered or pre-authorised (Entra offers neither dynamic registration nor client metadata documents)",
        "set `[auth] max_token_lifetime_s = 5400` explicitly in `umbel.toml` when Entra's 60 to 90 minute tokens are used (D203: the `entra` preset no longer raises the host-wide limit on its own)",
        "no continuous access evaluation (`xms_cc`) on the API app, whose long-lived tokens exceed `max_token_lifetime_s`",
    ],
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_preset_reads_back_from_its_spelling() {
        for preset in Preset::ALL {
            assert_eq!(Preset::parse(preset.as_str()), Some(preset));
        }
        assert_eq!(Preset::parse("Entra"), None);
        assert_eq!(Preset::listed(), "\"better-auth\" or \"entra\"");
    }

    #[test]
    fn better_auth_keeps_todays_rules_and_entra_loosens_them() {
        let better = Preset::BetterAuth.defaults();
        assert_eq!(better.token_types, [TokenType::AtJwt]);
        assert_eq!(better.scope_claims, [ScopeClaim::Scope]);
        assert!(!better.audience_required && !better.qualifies_scopes);
        assert!(matches!(
            better.person_rules,
            PresetRules::Standard {
                acr_values: ["phr"],
                uv_amr: ["mfa"]
            }
        ));
        let entra = Preset::Entra.defaults();
        assert_eq!(entra.token_types, [TokenType::Jwt]);
        assert_eq!(entra.scope_claims, [ScopeClaim::Scp, ScopeClaim::Roles]);
        assert!(entra.audience_required && entra.qualifies_scopes);
        let PresetRules::Declared(rules) = entra.person_rules else {
            panic!("entra's rules are declared");
        };
        let names: Vec<&str> = rules.iter().map(|rule| rule.name).collect();
        assert_eq!(names, ["entra-passkey", "entra-hello"]);
        assert!(better.provisional && entra.provisional);
        assert!(
            better
                .provisional_warning
                .starts_with("preset better-auth is provisional: ")
        );
        assert!(
            entra
                .provisional_warning
                .starts_with("preset entra is provisional: ")
        );
        assert_eq!((better.checklist.len(), entra.checklist.len()), (8, 8));
    }
}
