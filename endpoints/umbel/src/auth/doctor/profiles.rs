//! The auth profiles' parts of the doctor (the auth profiles specification): `auth.provider`
//! (7.4) and `auth.person`'s warning for a declared assurance rule (6.2).

use super::{Findings, listed};
use crate::auth::presets::Preset;
use crate::doctor::Check;
use crate::workspace::{AssuranceRule, AuthConfig, Config, IssuerConfig, PersonLogin, ScopeClaim};

// ── auth.provider ───────────────────────────────────────────────────────────────────────────────

/// `text` in double quotes, as `umbel.toml` spells a string.
fn quoted(text: &str) -> String {
    format!("\"{text}\"")
}

/// `items` as `umbel.toml` spells an array of strings.
fn quoted_list<'i>(items: impl IntoIterator<Item = &'i str>) -> String {
    let items: Vec<String> = items.into_iter().map(quoted).collect();
    format!("[{}]", items.join(", "))
}

/// The value of an issuer's key `name` that its preset filled (7.2), as `umbel.toml` spells it.
fn issuer_value(issuer: &IssuerConfig, name: &str) -> Option<String> {
    let profile = &issuer.profile;
    Some(match name {
        "subject_claim" => quoted(&issuer.subject_claim),
        "algorithms" => quoted_list(issuer.algorithms.iter().map(String::as_str)),
        "token_types" => quoted_list(profile.token_types.iter().map(|t| t.as_str())),
        "token_id_claim" => quoted(profile.token_id_claim.as_str()),
        "client_id_claim" => quoted(profile.client_id_claim.as_str()),
        "scope_claims" => quoted_list(profile.scope_claims.iter().map(|c| c.as_str())),
        "services" => {
            let services = issuer.services.as_ref()?;
            match &services.claim {
                Some(claim) => format!(
                    "{{ claim = {{ name = {}, value = {} }} }}",
                    quoted(&claim.name),
                    quoted(&claim.value)
                ),
                None => format!(
                    "{{ clients = {} }}",
                    quoted_list(services.clients.iter().map(String::as_str))
                ),
            }
        }
        _ => return None,
    })
}

/// A declared rule as `umbel.toml` spells it, with its non-empty keys.
fn rule_value(rule: &AssuranceRule) -> String {
    let mut keys = vec![
        format!("name = {}", quoted(&rule.name)),
        format!("acr_claim = {}", quoted(rule.acr_claim.as_str())),
        format!(
            "acr_values = {}",
            quoted_list(rule.acr_values.iter().map(String::as_str))
        ),
    ];
    for (name, values) in [("amr_all", &rule.amr_all), ("amr_any", &rule.amr_any)] {
        if !values.is_empty() {
            keys.push(format!(
                "{name} = {}",
                quoted_list(values.iter().map(String::as_str))
            ));
        }
    }
    format!("{{ {} }}", keys.join(", "))
}

/// The value of a person login's key `name` that its issuer's preset filled (7.2).
fn login_value(login: &PersonLogin, name: &str) -> Option<String> {
    Some(match name {
        "subject_claim" => quoted(&login.subject_claim),
        "scopes" => quoted_list(login.scopes.iter().map(String::as_str)),
        "claims_supported_check" => quoted(login.claims_supported_check.as_str()),
        "acr_values" => quoted_list(login.acr_values.iter().map(String::as_str)),
        "uv_amr" => quoted_list(login.uv_amr.iter().map(String::as_str)),
        "assurance" => {
            let rules: Vec<String> = login.assurance.iter().map(rule_value).collect();
            format!("[{}]", rules.join(", "))
        }
        _ => return None,
    })
}

/// Each of `keys` (dotted, each under `prefix`) as `<key> = <value>`.
fn filled_values(
    keys: &[String],
    prefix: &str,
    value: impl Fn(&str) -> Option<String>,
) -> Vec<String> {
    keys.iter()
        .map(|key| {
            key.strip_prefix(prefix)
                .and_then(&value)
                .map_or_else(|| key.clone(), |value| format!("{key} = {value}"))
        })
        .collect()
}

/// `auth.provider` (the auth profiles specification, 7.4): per issuer with a preset, the values it
/// filled and the provider's checklist as notes, and a warning while the preset is provisional;
/// for any issuer, a warning for 4's `scope` case and for an audience that is not the resource.
/// It never fails.
pub(super) fn provider(config: &Config) -> Check {
    let auth = &config.auth;
    let mut found = Findings::default();
    let mut warned_presets: Vec<Preset> = Vec::new();
    let mut named = Vec::new();
    for issuer in &auth.issuers {
        let alias = &issuer.alias;
        // 4: clients request qualified scopes; a provider putting bare or qualified scopes in
        // `scope` still passes, one putting only its own names does not.
        if auth.scope_qualifier.is_some()
            && issuer.access_tokens
            && issuer.profile.scope_claims.contains(&ScopeClaim::Scope)
        {
            found.warn(format!(
                "issuer `{alias}` reads `scope`; clients now request qualified scopes, so its tokens must carry qualified or bare Umbel scopes"
            ));
        }
        // 2.1 rule 6: an audience of the provider's own naming binds a token to an API
        // registration, not to this resource.
        if let Some(audience) = issuer
            .profile
            .audience
            .as_deref()
            .filter(|audience| config.http.public_url.as_deref() != Some(*audience))
        {
            found.warn(format!(
                "issuer `{alias}`'s tokens are for audience `{audience}`, not the resource; the binding to this resource holds only while that API registration serves this resource alone"
            ));
        }
        let Some(preset) = issuer.preset else {
            continue;
        };
        named.push(alias.clone());
        let defaults = preset.defaults();
        if defaults.provisional && !warned_presets.contains(&preset) {
            warned_presets.push(preset);
            found.warn(defaults.provisional_warning);
        }
        let mut filled = filled_values(
            &issuer.preset_filled,
            &format!("auth.issuers.{alias}."),
            |name| issuer_value(issuer, name),
        );
        for namespace in &auth.namespaces {
            if let Some(login) = namespace.person.as_ref().filter(|p| &p.issuer == alias) {
                filled.extend(filled_values(
                    &login.preset_filled,
                    &format!("auth.namespaces.{}.person.", namespace.id),
                    |name| login_value(login, name),
                ));
            }
        }
        found.note(if filled.is_empty() {
            format!(
                "issuer `{alias}`: the {} preset filled none of this issuer's or its person logins' keys, since the file sets each",
                preset.as_str()
            )
        } else {
            format!(
                "issuer `{alias}`: the {} preset filled {}",
                preset.as_str(),
                filled.join(", ")
            )
        });
        let items: Vec<String> = defaults
            .checklist
            .iter()
            .enumerate()
            .map(|(at, item)| format!("({}) {item}", at + 1))
            .collect();
        found.note(format!(
            "issuer `{alias}`: confirm at {} what Umbel cannot see: {}",
            defaults.provider,
            items.join("; ")
        ));
    }
    // 7.2: the qualifier a preset filled is host-wide.
    if auth
        .preset_filled
        .iter()
        .any(|key| key == "auth.scope_qualifier")
        && let Some(qualifier) = &auth.scope_qualifier
    {
        let by: Vec<String> = auth
            .issuers
            .iter()
            .filter(|issuer| {
                issuer.access_tokens
                    && issuer
                        .preset
                        .is_some_and(|preset| preset.defaults().qualifies_scopes)
            })
            .map(|issuer| {
                format!(
                    "{} (issuer `{}`)",
                    issuer.preset.map_or("", Preset::as_str),
                    issuer.alias
                )
            })
            .collect();
        found.note(format!(
            "the {} preset filled auth.scope_qualifier = {}, http.public_url followed by /; it applies to every issuer, so every scope Umbel publishes is qualified by it",
            by.join(" and "),
            quoted(qualifier)
        ));
    }
    // D203: the entra preset leaves the host-wide token lifetime as it is.
    if auth
        .issuers
        .iter()
        .any(|issuer| issuer.access_tokens && issuer.preset == Some(Preset::Entra))
    {
        let lifetime = auth.max_token_lifetime_s;
        found.note(if lifetime < 5_400 {
            format!(
                "auth.max_token_lifetime_s is {lifetime}: the entra preset does not raise it (D203), and Entra's tokens live 60 to 90 minutes, so one living longer than {lifetime} seconds is refused; set it to 5400 explicitly to admit the full range"
            )
        } else {
            format!(
                "auth.max_token_lifetime_s is {lifetime}, set in the file, which admits the full range of Entra's 60 to 90 minute tokens (D203)"
            )
        });
    }
    let passed = if named.is_empty() {
        "No issuer names a preset".to_owned()
    } else {
        format!(
            "Each preset is confirmed against a real deployment, and each issuer reads its tokens for this resource ({})",
            listed(&named)
        )
    };
    found.into_check(
        "auth.provider",
        passed,
        "Confirm each item of a preset's checklist at the provider; a provisional preset stays so until a real deployment confirms it (auth profiles specification, 7.3). With auth.scope_qualifier set, have an issuer that reads scope carry qualified or bare Umbel scopes, or, on an issuer with verify = \"jwt\", set scope_claims = [\"scp\"] (an introspected issuer reads RFC 7662's scope only). Register an API whose audience is not http.public_url for this resource alone.",
    )
}

/// `auth.person`'s warning for a declared assurance rule (the auth profiles specification, 6.2):
/// what Umbel cannot check, and, when no method it requires is multi-factor or user-verifying
/// (`mfa` or one of RFC 8176's six user-verification methods), that a single factor may pass.
fn declared_rule(ns: &str, rule: &AssuranceRule) -> String {
    let mut warning = format!(
        "namespace `{ns}`: assurance rule `{}` is the deployer's: Umbel cannot check that `{}` `{}` means a phishing-resistant login with user verification (D115, D181). Logins it proves are recorded as level `declared`, which a space's `verified_levels` admits only where it lists `declared`.",
        rule.name,
        rule.acr_claim.as_str(),
        rule.acr_values.join(", ")
    );
    if !requires_strong_method(rule) {
        warning.push_str(
            " It requires no multi-factor or user-verification method, so a single factor may pass.",
        );
    }
    warning
}

/// Whether every login `rule` matches shows `mfa` or one of [`crate::auth::UV_AMR_METHODS`]: one of
/// them in `amr_all`, or, with `amr_any` set, every method there one of them (any one of
/// `amr_any` suffices, so a weak one there lets a login through without a strong one).
fn requires_strong_method(rule: &AssuranceRule) -> bool {
    let strong = |method: &String| {
        method == crate::auth::MFA_AMR || crate::auth::UV_AMR_METHODS.contains(&method.as_str())
    };
    rule.amr_all.iter().any(strong) || (!rule.amr_any.is_empty() && rule.amr_any.iter().all(strong))
}

/// `auth.person`'s warning for each declared rule of a namespace's login (6.2): the deployer's
/// account of a person, which Umbel cannot check; it warns and never fails, since the deployer
/// chose it.
pub(super) fn declared_rules(found: &mut Findings, ns: &str, rules: &[AssuranceRule]) {
    for rule in rules {
        found.warn(declared_rule(ns, rule));
    }
}

/// `auth.person`'s suggestion, naming the standard rule as the strict choice when a login has a
/// declared rule (6.2).
pub(super) fn person_suggestion(auth: &AuthConfig) -> String {
    let mut suggestion = "Give each person login acr_values its provider lists in acr_values_supported and that require user verification, and uv_amr from RFC 8176 (pin, fpt, face, iris, retina, vbm), or mfa (a passkey login) where every class is phr or phrh; use a provider that publishes acr and amr in claims_supported.".to_owned();
    if auth
        .namespaces
        .iter()
        .filter_map(|namespace| namespace.person.as_ref())
        .any(|login| !login.assurance.is_empty())
    {
        suggestion.push_str(" The standard rule (acr_values and uv_amr, without declared assurance rules) is the strict choice: Umbel checks what its logins prove and records them as level verified.");
    }
    suggestion
}
