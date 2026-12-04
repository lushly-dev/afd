//! `spec/authorization.md` M3: AFD's JWT verifier, one test per rule, each with a token signed by
//! a key generated here and built to break only that rule. RSA (PKCS #1 v1.5 and PSS), EC P-256
//! and P-384, and Ed25519.
#![cfg(feature = "server-auth")]

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use afd::server::auth::{
    check_claims, check_introspection, AuthConfigError, AuthRefusal, Authorization, ClaimProfile,
    ClientCertificate, ClientIdClaim, Credentials, Jwk, JwtIssuer, JwtVerifier, KeyError,
    KeySource, ProtectedResource, RuleCode, ScopeClaim, SigningAlgorithm, StaticKeys, TokenIdClaim,
    TokenRules, TokenType, TokenVerifier,
};
use async_trait::async_trait;
use common::auth::*;
use serde_json::{json, Value};

async fn refused(token: &str) -> RuleCode {
    refused_by(&verifier(), token).await
}

async fn refused_by(verifier: &JwtVerifier, token: &str) -> RuleCode {
    match verifier.verify_token(token, None).await {
        Ok(credentials) => panic!("accepted: {credentials:?}"),
        Err(refusal) => refusal.rule,
    }
}

async fn accepted(token: &str) -> Credentials {
    verifier().verify_token(token, None).await.unwrap()
}

/// `claims()` with `change` applied, signed by the EC P-256 key.
fn token_with(change: impl FnOnce(&mut serde_json::Map<String, Value>)) -> String {
    let mut claims = claims();
    change(claims.as_object_mut().unwrap());
    sign(&header("ES256", "ec256"), &claims, ec256())
}

/// A header with `change` applied, over valid claims, signed by the RSA key with RS256.
fn header_with(change: impl FnOnce(&mut serde_json::Map<String, Value>)) -> String {
    let mut header = header("RS256", "rsa");
    change(header.as_object_mut().unwrap());
    sign_raw(&header.to_string(), &claims().to_string(), rsa(), "RS256")
}

// ─── Every algorithm and key type verifies ───────────────────────────────────────────────────

#[tokio::test]
async fn every_algorithm_verifies_with_its_key() {
    for (alg, kid, key) in [
        ("RS256", "rsa", rsa()),
        ("RS384", "rsa", rsa()),
        ("RS512", "rsa", rsa()),
        ("PS256", "rsa", rsa()),
        ("PS384", "rsa", rsa()),
        ("PS512", "rsa", rsa()),
        ("ES256", "ec256", ec256()),
        ("ES384", "ec384", ec384()),
        ("EdDSA", "ed25519", ed25519()),
    ] {
        let credentials = accepted(&valid_token(key, alg, kid)).await;
        assert_eq!(credentials.subject, "user-1", "{alg}");
        assert_eq!(credentials.client_id, "todo-agent");
        assert_eq!(credentials.issuer, ISSUER);
        assert_eq!(credentials.resource, RESOURCE);
        assert_eq!(credentials.scopes, ["todo:read", "todo:write"]);
        assert_eq!(credentials.issued_at, NOW - 60);
        assert_eq!(credentials.expires_at, NOW + 3540);
    }
}

// ─── Rule 1: route by shape ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_1_a_jws_from_an_unconfigured_issuer_is_unknown() {
    let token = token_with(|claims| {
        claims.insert("iss".into(), json!("https://other.example.com"));
    });
    assert_eq!(refused(&token).await, RuleCode::UnknownIssuer);
    // The issuer is compared exactly: a trailing slash is another issuer.
    let token = token_with(|claims| {
        claims.insert("iss".into(), json!("https://auth.example.com/"));
    });
    assert_eq!(refused(&token).await, RuleCode::UnknownIssuer);
}

#[tokio::test]
async fn rule_1_an_opaque_token_without_introspection_is_unknown() {
    assert_eq!(refused("opaque-token~value").await, RuleCode::UnknownIssuer);
    let parts = http::Request::new(()).into_parts().0;
    let refusal = verifier().verify("opaque-token", &parts).await.unwrap_err();
    assert_eq!(refusal.rule, RuleCode::UnknownIssuer);
    assert_eq!(refusal.issuer, None);
}

/// A host introspection verifier that records every token it is sent.
struct Introspection {
    calls: AtomicUsize,
    answer: Value,
}

#[async_trait]
impl TokenVerifier for Introspection {
    async fn verify(
        &self,
        _token: &str,
        request: &http::request::Parts,
    ) -> Result<Credentials, AuthRefusal> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let certificate = request
            .extensions
            .get::<ClientCertificate>()
            .map(ClientCertificate::thumbprint);
        check_introspection(&self.answer, ISSUER, &rules(), NOW, certificate)
            .map_err(|rule| AuthRefusal::new(rule).with_issuer("introspection"))
    }
}

#[tokio::test]
async fn rule_1_opaque_tokens_go_to_introspection_and_jws_never_do() {
    let mut answer = claims();
    answer["active"] = json!(true);
    let introspection = Arc::new(Introspection {
        calls: AtomicUsize::new(0),
        answer,
    });
    let verifier = verifier()
        .with_introspection(Arc::clone(&introspection))
        .unwrap();
    let parts = http::Request::new(()).into_parts().0;
    let credentials = verifier.verify("opaque-token", &parts).await.unwrap();
    assert_eq!(credentials.subject, "user-1");
    assert_eq!(introspection.calls.load(Ordering::SeqCst), 1);
    // A JWS from an unknown issuer is never sent to the introspection issuer.
    let foreign = token_with(|claims| {
        claims.insert("iss".into(), json!("https://other.example.com"));
    });
    let refusal = verifier.verify(&foreign, &parts).await.unwrap_err();
    assert_eq!(refusal.rule, RuleCode::UnknownIssuer);
    assert_eq!(introspection.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn rule_1_a_payload_that_is_not_one_json_object_is_unknown() {
    let header = header("ES256", "ec256").to_string();
    // A repeated member is refused, never read as its last value.
    let payload = claims()
        .to_string()
        .replacen('{', "{\"iss\":\"https://evil.example\",", 1);
    let token = sign_raw(&header, &payload, ec256(), "ES256");
    assert_eq!(refused(&token).await, RuleCode::UnknownIssuer);
    let token = sign_raw(&header, "[1]", ec256(), "ES256");
    assert_eq!(refused(&token).await, RuleCode::UnknownIssuer);
}

// ─── Rule 2: the header ──────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_2_typ() {
    let token = header_with(|header| {
        header.insert("typ".into(), json!("JWT"));
    });
    assert_eq!(refused(&token).await, RuleCode::Typ);
    let token = header_with(|header| {
        header.remove("typ");
    });
    assert_eq!(refused(&token).await, RuleCode::Typ);
    // A media type compares ignoring ASCII case.
    let token = header_with(|header| {
        header.insert("typ".into(), json!("Application/AT+JWT"));
    });
    accepted(&token).await;
    // A header that repeats a member is not read.
    let token = sign_raw(
        r#"{"alg":"RS256","typ":"at+jwt","kid":"rsa","typ":"JWT"}"#,
        &claims().to_string(),
        rsa(),
        "RS256",
    );
    assert_eq!(refused(&token).await, RuleCode::Typ);
}

#[tokio::test]
async fn rule_2_alg() {
    // `none`, with an empty signature.
    let header = json!({ "alg": "none", "typ": "at+jwt", "kid": "rsa" }).to_string();
    let token = format!("{}.{}.", b64(&header), b64(claims().to_string()));
    assert_eq!(refused(&token).await, RuleCode::Alg);
    // HS256, its MAC keyed with the RSA key's published modulus (the key confusion attack).
    let header = json!({ "alg": "HS256", "typ": "at+jwt", "kid": "rsa" }).to_string();
    let message = format!("{}.{}", b64(&header), b64(claims().to_string()));
    let public = rsa().jwk("rsa")["n"].as_str().unwrap().to_owned();
    let key = aws_lc_rs::hmac::Key::new(aws_lc_rs::hmac::HMAC_SHA256, public.as_bytes());
    let mac = aws_lc_rs::hmac::sign(&key, message.as_bytes());
    let token = format!("{message}.{}", b64(mac.as_ref()));
    assert_eq!(refused(&token).await, RuleCode::Alg);
    // An algorithm the issuer does not list.
    let keys = StaticKeys::from_jwks(&jwks()).unwrap();
    let rs256_only = JwtIssuer::new("auth", ISSUER, [SigningAlgorithm::RS256], keys).unwrap();
    let narrow = JwtVerifier::new(rules(), vec![rs256_only])
        .unwrap()
        .with_clock(afd::fixed_clock(NOW * 1000));
    assert_eq!(
        refused_by(&narrow, &valid_token(ec256(), "ES256", "ec256")).await,
        RuleCode::Alg
    );
    // ES512 is never listed: the backend cannot verify it.
    let token = header_with(|header| {
        header.insert("alg".into(), json!("ES512"));
    });
    assert_eq!(refused(&token).await, RuleCode::Alg);
}

#[tokio::test]
async fn rule_2_kid() {
    let token = header_with(|header| {
        header.remove("kid");
    });
    assert_eq!(refused(&token).await, RuleCode::Kid);
    let token = header_with(|header| {
        header.insert("kid".into(), json!(""));
    });
    assert_eq!(refused(&token).await, RuleCode::Kid);
}

#[tokio::test]
async fn rule_2_crit() {
    let token = header_with(|header| {
        header.insert("crit".into(), json!(["exp"]));
    });
    assert_eq!(refused(&token).await, RuleCode::Crit);
}

#[tokio::test]
async fn rule_2_key_references() {
    for (member, value) in [
        ("jku", json!("https://attacker.example/jwks.json")),
        ("x5u", json!("https://attacker.example/cert.pem")),
        ("x5c", json!(["MIIB"])),
        ("jwk", rsa_other().jwk("rsa")),
    ] {
        let token = header_with(|header| {
            header.insert(member.into(), value);
        });
        assert_eq!(refused(&token).await, RuleCode::KeyReference, "{member}");
    }
}

// ─── Rule 3: the key ─────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_3_an_unknown_kid() {
    assert_eq!(
        refused(&valid_token(rsa(), "RS256", "nope")).await,
        RuleCode::Key
    );
}

#[tokio::test]
async fn rule_3_the_key_must_fit_the_header() {
    // An RSA algorithm naming an EC key.
    assert_eq!(
        refused(&valid_token(ec256(), "RS256", "ec256")).await,
        RuleCode::Key
    );
    // ES256 naming the P-384 key.
    assert_eq!(
        refused(&valid_token(ec384(), "ES256", "ec384")).await,
        RuleCode::Key
    );
    // EdDSA naming an RSA key.
    assert_eq!(
        refused(&valid_token(rsa(), "EdDSA", "rsa")).await,
        RuleCode::Key
    );
}

async fn refused_with_key(jwk: Value) -> RuleCode {
    let keys = StaticKeys::from_jwks(&json!({ "keys": [jwk] })).unwrap();
    let issuer = JwtIssuer::new("auth", ISSUER, every_algorithm(), keys).unwrap();
    let verifier = JwtVerifier::new(rules(), vec![issuer])
        .unwrap()
        .with_clock(afd::fixed_clock(NOW * 1000));
    refused_by(&verifier, &valid_token(rsa(), "RS256", "rsa")).await
}

#[tokio::test]
async fn rule_3_alg_use_and_key_ops_on_the_key() {
    let mut key = rsa().jwk("rsa");
    key["alg"] = json!("PS256");
    assert_eq!(refused_with_key(key).await, RuleCode::Key);
    let mut key = rsa().jwk("rsa");
    key["use"] = json!("enc");
    assert_eq!(refused_with_key(key).await, RuleCode::Key);
    let mut key = rsa().jwk("rsa");
    key["key_ops"] = json!(["sign"]);
    assert_eq!(refused_with_key(key).await, RuleCode::Key);
    // Unusable material: a modulus that is not base64url.
    let mut key = rsa().jwk("rsa");
    key["n"] = json!("not base64url!");
    assert_eq!(refused_with_key(key).await, RuleCode::Key);
}

#[tokio::test]
async fn rule_3_an_ed448_key_is_refused() {
    let keys = StaticKeys::from_jwks(&json!({ "keys": [
        { "kty": "OKP", "kid": "ed448", "crv": "Ed448", "x": b64([7u8; 57]) },
    ] }))
    .unwrap();
    let issuer = JwtIssuer::new("auth", ISSUER, every_algorithm(), keys).unwrap();
    let verifier = JwtVerifier::new(rules(), vec![issuer])
        .unwrap()
        .with_clock(afd::fixed_clock(NOW * 1000));
    let token = valid_token(ed25519(), "EdDSA", "ed448");
    assert_eq!(refused_by(&verifier, &token).await, RuleCode::Key);
}

/// A key source that cannot answer.
struct Down;

#[async_trait]
impl KeySource for Down {
    async fn key(&self, _issuer: &str, _kid: &str) -> Result<Jwk, KeyError> {
        Err(KeyError::Unavailable)
    }
}

#[tokio::test]
async fn rule_3_a_key_source_that_cannot_answer_fails_closed() {
    let issuer = JwtIssuer::new("auth", ISSUER, every_algorithm(), Down).unwrap();
    let verifier = JwtVerifier::new(rules(), vec![issuer])
        .unwrap()
        .with_clock(afd::fixed_clock(NOW * 1000));
    let refusal = verifier
        .verify_token(&valid_token(rsa(), "RS256", "rsa"), None)
        .await
        .unwrap_err();
    assert_eq!(refusal.rule, RuleCode::Unavailable);
    assert_eq!(refusal.issuer.as_deref(), Some("auth"));
}

// ─── Rule 4: the signature ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_4_signature() {
    // Signed by another key under the same kid.
    assert_eq!(
        refused(&valid_token(rsa_other(), "RS256", "rsa")).await,
        RuleCode::Signature
    );
    // A payload changed after signing.
    let token = valid_token(ed25519(), "EdDSA", "ed25519");
    let parts: Vec<&str> = token.split('.').collect();
    let mut changed = claims();
    changed["sub"] = json!("user-2");
    let forged = format!("{}.{}.{}", parts[0], b64(changed.to_string()), parts[2]);
    assert_eq!(refused(&forged).await, RuleCode::Signature);
    // PS256 signed, RS256 claimed.
    let header = header("RS256", "rsa").to_string();
    let token = sign_raw(&header, &claims().to_string(), rsa(), "PS256");
    assert_eq!(refused(&token).await, RuleCode::Signature);
    // A signature that is not base64url.
    let token = format!("{}.{}.{}", parts[0], parts[1], "AAAA");
    assert_eq!(refused(&token).await, RuleCode::Signature);
}

// ─── Rule 5: the issuer ──────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_5_issuer() {
    // A JWS reaches rule 5 only through the issuer its `iss` names exactly, so rule 5 is checked
    // where a host applies it: an introspection answer and the shared claim rules.
    let mut answer = claims();
    answer["active"] = json!(true);
    answer["iss"] = json!("https://other.example.com");
    assert_eq!(
        check_introspection(&answer, ISSUER, &rules(), NOW, None),
        Err(RuleCode::Issuer)
    );
    let mut claims = claims();
    claims["iss"] = json!(42);
    assert_eq!(
        check_claims(claims.as_object().unwrap(), ISSUER, &rules(), NOW, None),
        Err(RuleCode::Issuer)
    );
}

// ─── Rule 6: the audience ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_6_audience() {
    for aud in [
        json!("https://other.example.com/mcp"),
        json!([RESOURCE, "https://other.example.com/mcp"]),
        json!("https://todo.example.com/mcp/"),
        json!(null),
    ] {
        let token = token_with(|claims| {
            claims.insert("aud".into(), aud.clone());
        });
        assert_eq!(refused(&token).await, RuleCode::Audience, "{aud}");
    }
    let token = token_with(|claims| {
        claims.remove("aud");
    });
    assert_eq!(refused(&token).await, RuleCode::Audience);
    let token = token_with(|claims| {
        claims.insert("aud".into(), json!(["HTTPS://TODO.example.com/mcp"]));
    });
    accepted(&token).await;
}

// ─── Rule 7: the required claims ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_7_claims() {
    for missing in ["exp", "iat", "jti", "sub", "client_id"] {
        let token = token_with(|claims| {
            claims.remove(missing);
        });
        assert_eq!(refused(&token).await, RuleCode::Claims, "no {missing}");
    }
    for (claim, value) in [
        ("sub", json!("")),
        ("sub", json!("u".repeat(256))),
        ("sub", json!("user\u{7}1")),
        ("client_id", json!(null)),
        ("jti", json!(7)),
        ("exp", json!("1793019540")),
        ("nbf", json!(true)),
        ("auth_time", json!("yesterday")),
        ("acr", json!("a".repeat(256))),
    ] {
        let token = token_with(|claims| {
            claims.insert(claim.into(), value.clone());
        });
        assert_eq!(refused(&token).await, RuleCode::Claims, "{claim}: {value}");
    }
    let token = token_with(|claims| {
        claims.insert("sub".into(), json!("é".repeat(255)));
        claims.insert("auth_time".into(), json!(NOW - 120));
        claims.insert("acr".into(), json!("phr"));
    });
    let credentials = accepted(&token).await;
    assert_eq!(credentials.auth_time, Some(NOW - 120));
    assert_eq!(credentials.acr.as_deref(), Some("phr"));
}

// ─── Rule 8: time ────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_8_expired() {
    let token = token_with(|claims| {
        claims.insert("iat".into(), json!(NOW - 3660));
        claims.insert("exp".into(), json!(NOW - 60));
    });
    assert_eq!(refused(&token).await, RuleCode::Expired);
    let token = token_with(|claims| {
        claims.insert("iat".into(), json!(NOW - 3659));
        claims.insert("exp".into(), json!(NOW - 59));
    });
    accepted(&token).await;
}

#[tokio::test]
async fn rule_8_not_yet_valid() {
    let token = token_with(|claims| {
        claims.insert("iat".into(), json!(NOW + 61));
        claims.insert("exp".into(), json!(NOW + 3600));
    });
    assert_eq!(refused(&token).await, RuleCode::NotYetValid);
    let token = token_with(|claims| {
        claims.insert("nbf".into(), json!(NOW + 61));
    });
    assert_eq!(refused(&token).await, RuleCode::NotYetValid);
    let token = token_with(|claims| {
        claims.insert("nbf".into(), json!(NOW + 60));
    });
    accepted(&token).await;
}

#[tokio::test]
async fn rule_8_lifetime() {
    let token = token_with(|claims| {
        claims.insert("iat".into(), json!(NOW - 60));
        claims.insert("exp".into(), json!(NOW + 3541));
    });
    assert_eq!(refused(&token).await, RuleCode::Lifetime);
    // The skew and the lifetime are configured, never defaulted by the library.
    let strict = verifier_with(
        rules()
            .with_clock_skew_s(0)
            .unwrap()
            .with_max_token_lifetime_s(600)
            .unwrap(),
    );
    let token = token_with(|claims| {
        claims.insert("iat".into(), json!(NOW - 60));
        claims.insert("exp".into(), json!(NOW + 600));
    });
    assert_eq!(refused_by(&strict, &token).await, RuleCode::Lifetime);
    let token = token_with(|claims| {
        claims.insert("iat".into(), json!(NOW + 1));
        claims.insert("exp".into(), json!(NOW + 500));
    });
    assert_eq!(refused_by(&strict, &token).await, RuleCode::NotYetValid);
}

// ─── Rule 9: scopes ──────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn rule_9_scope_malformed() {
    for scope in [
        json!("todo:read  todo:write"),
        json!(["todo:read"]),
        json!(null),
    ] {
        let token = token_with(|claims| {
            claims.insert("scope".into(), scope.clone());
        });
        assert_eq!(refused(&token).await, RuleCode::ScopeMalformed, "{scope}");
    }
}

#[tokio::test]
async fn rule_9_scopes_too_many() {
    let many: Vec<String> = (1..=65).map(|n| format!("todo:s{n}")).collect();
    let token = token_with(|claims| {
        claims.insert("scope".into(), json!(many.join(" ")));
    });
    assert_eq!(refused(&token).await, RuleCode::ScopesTooMany);
    // Under a prefix, only its scopes count.
    let prefixed = verifier_with(rules().with_scope_prefix("other").unwrap());
    let credentials = prefixed.verify_token(&token, None).await.unwrap();
    assert_eq!(credentials.scopes.len(), 65);
}

// ─── Rule 10: binding ────────────────────────────────────────────────────────────────────────

fn parts_with_certificate(der: Option<&[u8]>) -> http::request::Parts {
    let mut parts = http::Request::new(()).into_parts().0;
    if let Some(der) = der {
        parts.extensions.insert(ClientCertificate::from_der(der));
    }
    parts
}

#[tokio::test]
async fn rule_10_dpop_is_refused() {
    let token = token_with(|claims| {
        claims.insert(
            "cnf".into(),
            json!({ "jkt": "0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I" }),
        );
    });
    assert_eq!(refused(&token).await, RuleCode::DpopUnsupported);
}

#[tokio::test]
async fn rule_10_certificate_binding() {
    let certificate = b"a test client certificate (DER)";
    let token = token_with(|claims| {
        claims.insert("cnf".into(), json!({ "x5t#S256": thumbprint(certificate) }));
    });
    let verifier = verifier();
    let credentials = verifier
        .verify(&token, &parts_with_certificate(Some(certificate)))
        .await
        .unwrap();
    assert_eq!(
        credentials.certificate_thumbprint.as_deref(),
        Some(thumbprint(certificate).as_str())
    );
    let other = verifier
        .verify(
            &token,
            &parts_with_certificate(Some(b"another certificate")),
        )
        .await
        .unwrap_err();
    assert_eq!(other.rule, RuleCode::Binding);
    let none = verifier
        .verify(&token, &parts_with_certificate(None))
        .await
        .unwrap_err();
    assert_eq!(none.rule, RuleCode::Binding);
}

#[tokio::test]
async fn rule_10_bound_tokens_required() {
    let bound = verifier_with(rules().with_require_bound_tokens(true));
    let refusal = bound
        .verify(
            &valid_token(rsa(), "RS256", "rsa"),
            &parts_with_certificate(Some(b"cert")),
        )
        .await
        .unwrap_err();
    assert_eq!(refusal.rule, RuleCode::Binding);
}

// ─── Introspection ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn introspection_inactive_and_missing_fields() {
    let mut answer = claims();
    answer["active"] = json!(false);
    assert_eq!(
        check_introspection(&answer, ISSUER, &rules(), NOW, None),
        Err(RuleCode::Inactive)
    );
    let mut answer = claims();
    answer["active"] = json!(true);
    answer.as_object_mut().unwrap().remove("client_id");
    assert_eq!(
        check_introspection(&answer, ISSUER, &rules(), NOW, None),
        Err(RuleCode::Claims)
    );
}

// ─── Configuration ───────────────────────────────────────────────────────────────────────────

#[test]
fn configuration_is_checked() {
    let keys = || StaticKeys::from_jwks(&jwks()).unwrap();
    assert!(JwtIssuer::new("", ISSUER, every_algorithm(), keys()).is_err());
    assert!(JwtIssuer::new("a b", ISSUER, every_algorithm(), keys()).is_err());
    assert!(JwtIssuer::new("auth", "http://auth.example.com", every_algorithm(), keys()).is_err());
    assert!(JwtIssuer::new("auth", ISSUER, [], keys()).is_err());
    assert!(JwtVerifier::new(rules(), vec![]).is_err());
    let issuer = JwtIssuer::new("auth", ISSUER, every_algorithm(), keys()).unwrap();
    let again = JwtIssuer::new("again", ISSUER, every_algorithm(), keys()).unwrap();
    assert!(JwtVerifier::new(rules(), vec![issuer, again]).is_err());
    assert!(StaticKeys::from_jwks(&json!({ "keys": [{ "kty": "RSA" }] })).is_err());
    assert!(StaticKeys::from_jwks(&json!({
        "keys": [rsa().jwk("k"), ec256().jwk("k")]
    }))
    .is_err());
    assert!(TokenRules::new(RESOURCE)
        .unwrap()
        .with_clock_skew_s(301)
        .is_err());
}

#[test]
fn refusals_and_debug_output_never_hold_the_token() {
    let token = valid_token(rsa(), "RS256", "rsa");
    let credentials = Credentials::new(ISSUER, "user-1", "todo-agent", RESOURCE, 1, 2);
    let printed = format!("{credentials:?} {:?}", AuthRefusal::new(RuleCode::Key));
    assert!(!printed.contains(&token));
    assert!(!printed.contains("user-1"));
    assert!(!printed.contains("todo-agent"));
    assert_eq!(
        format!("{:?}", ClientCertificate::from_der(b"x")),
        "ClientCertificate([redacted])"
    );
    for rule in RuleCode::ALL {
        assert_eq!(RuleCode::from_name(rule.as_str()), Some(rule));
    }
}

// ─── Claim profiles and scope qualifier (M3.2, M3.3, M5, M7) ─────────────────────────────────

fn verifier_with_profile(rules: TokenRules, profile: ClaimProfile) -> JwtVerifier {
    let keys = StaticKeys::from_jwks(&jwks()).unwrap();
    let issuer = JwtIssuer::new("auth", ISSUER, every_algorithm(), keys)
        .unwrap()
        .with_profile(profile);
    JwtVerifier::new(rules, vec![issuer])
        .unwrap()
        .with_clock(afd::fixed_clock(NOW * 1000))
}

fn jwt_header() -> Value {
    json!({ "alg": "ES256", "typ": "JWT", "kid": "ec256" })
}

#[tokio::test]
async fn claim_profile_jwt_typ_passes_jwt_profile_and_fails_default() {
    let token = sign(&jwt_header(), &claims(), ec256());
    // Default profile refuses `typ: "JWT"`.
    assert_eq!(refused(&token).await, RuleCode::Typ);

    // JWT-only profile admits `typ: "JWT"` and refuses `typ: "at+jwt"` and absent `typ`.
    let jwt_only = ClaimProfile::default()
        .with_token_types([TokenType::Jwt])
        .unwrap();
    let v = verifier_with_profile(rules(), jwt_only);
    let credentials = v.verify_token(&token, None).await.unwrap();
    assert_eq!(credentials.subject, "user-1");

    let at_jwt = valid_token(ec256(), "ES256", "ec256");
    assert_eq!(refused_by(&v, &at_jwt).await, RuleCode::Typ);

    let no_typ = sign(
        &json!({ "alg": "ES256", "kid": "ec256" }),
        &claims(),
        ec256(),
    );
    assert_eq!(refused_by(&v, &no_typ).await, RuleCode::Typ);
}

#[tokio::test]
async fn claim_profile_guid_audience_is_byte_equal_and_preserves_resource() {
    let guid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    let profile = ClaimProfile::default().with_audience(guid).unwrap();
    let v = verifier_with_profile(rules(), profile);

    let good = token_with(|c| {
        c.insert("aud".into(), json!(guid));
    });
    let credentials = v.verify_token(&good, None).await.unwrap();
    assert_eq!(credentials.resource, RESOURCE);

    let array_one = token_with(|c| {
        c.insert("aud".into(), json!([guid]));
    });
    assert_eq!(
        v.verify_token(&array_one, None).await.unwrap().resource,
        RESOURCE
    );

    let wrong_case = token_with(|c| {
        c.insert("aud".into(), json!(guid.to_uppercase()));
    });
    assert_eq!(refused_by(&v, &wrong_case).await, RuleCode::Audience);

    let array_two = token_with(|c| {
        c.insert("aud".into(), json!([guid, RESOURCE]));
    });
    assert_eq!(refused_by(&v, &array_two).await, RuleCode::Audience);
}

#[tokio::test]
async fn claim_profile_uti_azp_and_appid() {
    let uti_azp = ClaimProfile::default()
        .with_token_id_claim(TokenIdClaim::Uti)
        .with_client_id_claim(ClientIdClaim::Azp);
    let v = verifier_with_profile(rules(), uti_azp);

    let token = token_with(|c| {
        c.remove("jti");
        c.remove("client_id");
        c.insert("uti".into(), json!("uti-1"));
        c.insert("azp".into(), json!("azp-client"));
    });
    let credentials = v.verify_token(&token, None).await.unwrap();
    assert_eq!(credentials.client_id, "azp-client");

    let missing_uti = token_with(|c| {
        c.insert("azp".into(), json!("azp-client"));
    });
    assert_eq!(refused_by(&v, &missing_uti).await, RuleCode::Claims);

    let appid = ClaimProfile::default().with_client_id_claim(ClientIdClaim::Appid);
    let v_appid = verifier_with_profile(rules(), appid);
    let token_appid = token_with(|c| {
        c.remove("client_id");
        c.insert("appid".into(), json!("legacy-app"));
    });
    let credentials = v_appid.verify_token(&token_appid, None).await.unwrap();
    assert_eq!(credentials.client_id, "legacy-app");
}

#[tokio::test]
async fn claim_profile_scp_and_roles_joined_in_order() {
    let profile = ClaimProfile::default()
        .with_scope_claims([ScopeClaim::Scp, ScopeClaim::Roles])
        .unwrap();
    let v = verifier_with_profile(rules(), profile);

    let token = token_with(|c| {
        c.remove("scope");
        c.insert("scp".into(), json!("todo:read todo:write"));
        c.insert("roles".into(), json!(["todo:write", "todo:admin"]));
    });
    let credentials = v.verify_token(&token, None).await.unwrap();
    assert_eq!(
        credentials.scopes,
        ["todo:read", "todo:write", "todo:admin"]
    );

    let bad_roles = token_with(|c| {
        c.remove("scope");
        c.insert("roles".into(), json!("todo:admin"));
    });
    assert_eq!(refused_by(&v, &bad_roles).await, RuleCode::ScopeMalformed);
}

#[tokio::test]
async fn claim_profile_jwt_id_token_guards() {
    let profile = ClaimProfile::default()
        .with_token_types([TokenType::Jwt])
        .unwrap()
        .with_scope_claims([ScopeClaim::Scp, ScopeClaim::Roles])
        .unwrap();
    let v = verifier_with_profile(rules(), profile);

    // No configured scope claim present -> claims.
    let mut no_scope = claims();
    no_scope.as_object_mut().unwrap().remove("scope");
    let token = sign(&jwt_header(), &no_scope, ec256());
    assert_eq!(refused_by(&v, &token).await, RuleCode::Claims);

    // `roles` present with any of `nonce`, `at_hash` or `c_hash` -> claims.
    for forbidden in ["nonce", "at_hash", "c_hash"] {
        let mut id_token = no_scope.clone();
        id_token["roles"] = json!(["todo:read"]);
        id_token[forbidden] = json!("v-1");
        let token = sign(&jwt_header(), &id_token, ec256());
        assert_eq!(
            refused_by(&v, &token).await,
            RuleCode::Claims,
            "{forbidden}"
        );
    }

    // Empty `scp` passes with no scopes.
    let mut empty_scp = no_scope.clone();
    empty_scp["scp"] = json!("");
    let token = sign(&jwt_header(), &empty_scp, ec256());
    let credentials = v.verify_token(&token, None).await.unwrap();
    assert!(credentials.scopes.is_empty());

    // Default (`at+jwt`) profile ignores `nonce`.
    let with_nonce = token_with(|c| {
        c.insert("nonce".into(), json!("n-1"));
    });
    accepted(&with_nonce).await;
}

#[tokio::test]
async fn scope_qualifier_is_stripped_on_verify_and_prefixed_when_published() {
    let qualifier = "https://todo.example.com/mcp/";
    let guid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    let profile = ClaimProfile::default()
        .with_token_types([TokenType::Jwt])
        .unwrap()
        .with_audience(guid)
        .unwrap()
        .with_token_id_claim(TokenIdClaim::Uti)
        .with_client_id_claim(ClientIdClaim::Azp)
        .with_scope_claims([ScopeClaim::Scp, ScopeClaim::Roles])
        .unwrap();
    let qualified_rules = rules()
        .with_scope_qualifier(qualifier)
        .unwrap()
        .with_scope_prefix("todo")
        .unwrap()
        .with_scope_limit(3)
        .unwrap();
    let v = verifier_with_profile(qualified_rules.clone(), profile);

    let mut entra_claims = json!({
        "iss": ISSUER,
        "aud": guid,
        "sub": "user-1",
        "uti": "u-1",
        "azp": "entra-client",
        "iat": NOW - 60,
        "exp": NOW + 3540,
        "scp": format!("{qualifier} {qualifier}todo:read todo:write {qualifier}other:ext"),
        "roles": ["todo:write", format!("{qualifier}todo:admin")],
    });
    let token = sign(&jwt_header(), &entra_claims, ec256());
    let credentials = v.verify_token(&token, None).await.unwrap();
    assert_eq!(credentials.client_id, "entra-client");
    assert_eq!(credentials.resource, RESOURCE);
    assert_eq!(
        credentials.scopes,
        ["todo:read", "todo:write", "other:ext", "todo:admin"]
    );

    // Introspection also applies `TokenRules::scope_qualifier` under the default profile.
    let mut introspected = claims();
    introspected["active"] = json!(true);
    introspected["scope"] = json!(format!("{qualifier}todo:read todo:write"));
    let intro_creds =
        check_introspection(&introspected, ISSUER, &qualified_rules, NOW, None).unwrap();
    assert_eq!(intro_creds.scopes, ["todo:read", "todo:write"]);

    // One more `todo:` scope crosses the limit of 3 after stripping the qualifier.
    entra_claims["roles"] = json!(["todo:admin", format!("{qualifier}todo:delete")]);
    let over_limit = sign(&jwt_header(), &entra_claims, ec256());
    assert_eq!(refused_by(&v, &over_limit).await, RuleCode::ScopesTooMany);

    // ProtectedResource qualifies published scopes regardless of builder call order.
    let m1 = ProtectedResource::new(RESOURCE, [ISSUER])
        .unwrap()
        .with_scopes_supported(["todo:read"])
        .unwrap()
        .with_scope_qualifier(qualifier)
        .unwrap();
    let m2 = ProtectedResource::new(RESOURCE, [ISSUER])
        .unwrap()
        .with_scope_qualifier(qualifier)
        .unwrap()
        .with_scopes_supported(["todo:read"])
        .unwrap();
    assert_eq!(m1.document(), m2.document());
    assert_eq!(
        m1.document()["scopes_supported"],
        json!([format!("{qualifier}todo:read")])
    );
    assert_eq!(
        m1.unauthorized_challenge(false),
        format!("Bearer resource_metadata=\"{METADATA_URL}\", scope=\"{qualifier}todo:read\"")
    );
    assert_eq!(
        m1.forbidden_challenge(&["todo:write".to_owned()]),
        format!("Bearer error=\"insufficient_scope\", scope=\"{qualifier}todo:write\", resource_metadata=\"{METADATA_URL}\"")
    );
    assert_eq!(
        m1.forbidden_body(&["todo:write".to_owned()])["suggestion"],
        format!(
            "Obtain a token for {RESOURCE} that also grants {qualifier}todo:write, then retry."
        )
    );
}

#[test]
fn claim_profile_and_scope_qualifier_construction_errors() {
    assert!(matches!(
        ClaimProfile::default().with_token_types([]),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("token_types")
    ));
    assert!(matches!(
        ClaimProfile::default().with_token_types([TokenType::Jwt, TokenType::Jwt]),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("token_types")
    ));
    assert!(matches!(
        ClaimProfile::default().with_scope_claims([]),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("scope_claims")
    ));
    assert!(matches!(
        ClaimProfile::default().with_scope_claims([ScopeClaim::Scp, ScopeClaim::Scp]),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("scope_claims")
    ));
    assert!(ClaimProfile::default()
        .with_audience("a".repeat(255))
        .is_ok());
    for bad in [
        "".to_owned(),
        "a".repeat(256),
        "a b".to_owned(),
        "a\tb".to_owned(),
        "é".to_owned(),
    ] {
        assert!(
            matches!(
                ClaimProfile::default().with_audience(&bad),
                Err(AuthConfigError::InvalidOption(msg)) if msg.contains("audience")
            ),
            "{bad:?}"
        );
    }

    assert!(rules().with_scope_qualifier("a".repeat(255)).is_ok());
    assert!(metadata().with_scope_qualifier("a".repeat(255)).is_ok());
    for bad in [
        "".to_owned(),
        "a".repeat(256),
        "a b".to_owned(),
        "a\"b".to_owned(),
        "a\\b".to_owned(),
        "a\tb".to_owned(),
        "é".to_owned(),
    ] {
        assert!(
            matches!(
                rules().with_scope_qualifier(&bad),
                Err(AuthConfigError::InvalidScope(msg)) if msg.contains("scope qualifier")
            ),
            "TokenRules {bad:?}"
        );
        assert!(
            matches!(
                metadata().with_scope_qualifier(&bad),
                Err(AuthConfigError::InvalidScope(msg)) if msg.contains("scope qualifier")
            ),
            "ProtectedResource {bad:?}"
        );
    }
}

#[test]
fn authorization_rejects_mismatched_scope_qualifiers() {
    let qualifier = "https://todo.example.com/mcp/";
    let other = "https://other.example.com/mcp/";

    // Metadata sets qualifier, verifier does not -> InvalidOption.
    assert!(matches!(
        Authorization::new(
            metadata().with_scope_qualifier(qualifier).unwrap(),
            verifier()
        ),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("scope qualifier")
    ));

    // Verifier sets qualifier, metadata does not -> the metadata publishes the verifier's.
    let defaulted = Authorization::new(
        metadata().with_scopes_supported(["todo:read"]).unwrap(),
        verifier_with(rules().with_scope_qualifier(qualifier).unwrap()),
    )
    .unwrap();
    assert_eq!(defaulted.metadata().scope_qualifier(), Some(qualifier));
    assert_eq!(
        defaulted.metadata().document()["scopes_supported"],
        json!([format!("{qualifier}todo:read")])
    );

    // Different qualifiers -> InvalidOption.
    assert!(matches!(
        Authorization::new(
            metadata().with_scope_qualifier(qualifier).unwrap(),
            verifier_with(rules().with_scope_qualifier(other).unwrap())
        ),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("scope qualifier")
    ));

    // Matching qualifiers -> Ok.
    assert!(Authorization::new(
        metadata().with_scope_qualifier(qualifier).unwrap(),
        verifier_with(rules().with_scope_qualifier(qualifier).unwrap())
    )
    .is_ok());
}

#[test]
fn authorization_takes_the_verifiers_bound_token_rule_unless_set() {
    let bound = || verifier_with(rules().with_require_bound_tokens(true));
    // Metadata that never set the rule publishes the verifier's.
    let defaulted = Authorization::new(metadata(), bound()).unwrap();
    assert!(defaulted.metadata().bound_tokens_required());
    assert_eq!(
        defaulted.metadata().document()["tls_client_certificate_bound_access_tokens"],
        json!(true)
    );
    // An explicit rule that disagrees is still refused, in either direction.
    assert!(matches!(
        Authorization::new(metadata().with_bound_tokens_required(false), bound()),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("bound tokens")
    ));
    assert!(matches!(
        Authorization::new(metadata().with_bound_tokens_required(true), verifier()),
        Err(AuthConfigError::InvalidOption(msg)) if msg.contains("bound tokens")
    ));
    // A verifier that says no rules leaves unset metadata at `false`.
    let silent = Introspection {
        calls: AtomicUsize::new(0),
        answer: json!({}),
    };
    let plain = Authorization::new(metadata(), silent).unwrap();
    assert!(!plain.metadata().bound_tokens_required());
    assert_eq!(
        plain.metadata().document()["tls_client_certificate_bound_access_tokens"],
        json!(false)
    );
}

/// An introspection verifier that says its rules, so the JWT verifier can check them.
struct RuledIntrospection(TokenRules);

#[async_trait]
impl TokenVerifier for RuledIntrospection {
    async fn verify(
        &self,
        _token: &str,
        _request: &http::request::Parts,
    ) -> Result<Credentials, AuthRefusal> {
        Err(AuthRefusal::new(RuleCode::Unavailable))
    }

    fn rules(&self) -> Option<&TokenRules> {
        Some(&self.0)
    }
}

#[test]
fn introspection_must_agree_with_the_jwt_verifier() {
    let qualifier = "https://todo.example.com/mcp/";
    let refusal = |outer: TokenRules, inner: TokenRules| match verifier_with(outer)
        .with_introspection(RuledIntrospection(inner))
    {
        Err(AuthConfigError::InvalidOption(msg)) => msg,
        other => panic!("expected a refusal, got {other:?}"),
    };

    let msg = refusal(
        rules(),
        TokenRules::new("https://other.example.com/mcp").unwrap(),
    );
    assert!(msg.contains("resource"), "{msg}");
    let msg = refusal(rules(), rules().with_require_bound_tokens(true));
    assert!(msg.contains("require_bound_tokens"), "{msg}");
    let msg = refusal(rules().with_scope_qualifier(qualifier).unwrap(), rules());
    assert!(msg.contains("scope_qualifier"), "{msg}");
    let msg = refusal(rules(), rules().with_scope_qualifier(qualifier).unwrap());
    assert!(msg.contains("scope_qualifier"), "{msg}");
    let msg = refusal(
        rules().with_scope_qualifier(qualifier).unwrap(),
        rules()
            .with_scope_qualifier("https://other.example.com/mcp/")
            .unwrap(),
    );
    assert!(msg.contains("scope_qualifier"), "{msg}");

    // Agreeing rules, or none said, are accepted.
    let same = rules().with_scope_qualifier(qualifier).unwrap();
    assert!(verifier_with(same.clone())
        .with_introspection(RuledIntrospection(same))
        .is_ok());
    let silent = Introspection {
        calls: AtomicUsize::new(0),
        answer: json!({}),
    };
    assert!(verifier().with_introspection(silent).is_ok());
}

#[tokio::test]
async fn claim_profile_multi_issuer_and_dual_token_types_guard() {
    let entra_issuer = "https://entra.example.com/v2.0";
    let guid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    let entra_profile = ClaimProfile::default()
        .with_token_types([TokenType::Jwt])
        .unwrap()
        .with_audience(guid)
        .unwrap()
        .with_token_id_claim(TokenIdClaim::Uti)
        .with_client_id_claim(ClientIdClaim::Azp)
        .with_scope_claims([ScopeClaim::Scp, ScopeClaim::Roles])
        .unwrap();

    let default_iss = JwtIssuer::new(
        "default",
        ISSUER,
        every_algorithm(),
        StaticKeys::from_jwks(&jwks()).unwrap(),
    )
    .unwrap();
    let entra_iss = JwtIssuer::new(
        "entra",
        entra_issuer,
        every_algorithm(),
        StaticKeys::from_jwks(&jwks()).unwrap(),
    )
    .unwrap()
    .with_profile(entra_profile);
    let multi = JwtVerifier::new(rules(), vec![default_iss, entra_iss])
        .unwrap()
        .with_clock(afd::fixed_clock(NOW * 1000));

    // Default issuer accepts standard RFC 9068 token, refuses JWT typ.
    let std_token = valid_token(ec256(), "ES256", "ec256");
    let std_creds = multi.verify_token(&std_token, None).await.unwrap();
    assert_eq!(std_creds.issuer, ISSUER);
    assert_eq!(std_creds.client_id, "todo-agent");

    let std_jwt_typ = sign(&jwt_header(), &claims(), ec256());
    let refusal = multi.verify_token(&std_jwt_typ, None).await.unwrap_err();
    assert_eq!(refusal.rule, RuleCode::Typ);
    assert_eq!(refusal.issuer.as_deref(), Some("default"));

    // Entra-profiled issuer accepts its Entra-shaped token and refuses standard `at+jwt`.
    let entra_claims = json!({
        "iss": entra_issuer,
        "aud": guid,
        "sub": "user-entra",
        "uti": "u-multi",
        "azp": "entra-app",
        "iat": NOW - 60,
        "exp": NOW + 3540,
        "scp": "todo:read",
    });
    let entra_token = sign(&jwt_header(), &entra_claims, ec256());
    let entra_creds = multi.verify_token(&entra_token, None).await.unwrap();
    assert_eq!(entra_creds.issuer, entra_issuer);
    assert_eq!(entra_creds.client_id, "entra-app");
    assert_eq!(entra_creds.resource, RESOURCE);

    let entra_at_jwt = sign(&header("ES256", "ec256"), &entra_claims, ec256());
    let refusal = multi.verify_token(&entra_at_jwt, None).await.unwrap_err();
    assert_eq!(refusal.rule, RuleCode::Typ);
    assert_eq!(refusal.issuer.as_deref(), Some("entra"));

    // Dual `[AtJwt, Jwt]` profile still enforces rule 7's ID-token guard on an `at+jwt` token.
    let dual = ClaimProfile::default()
        .with_token_types([TokenType::AtJwt, TokenType::Jwt])
        .unwrap();
    let v_dual = verifier_with_profile(rules(), dual);
    let at_jwt_with_nonce = token_with(|c| {
        c.insert("nonce".into(), json!("n-1"));
    });
    assert_eq!(
        refused_by(&v_dual, &at_jwt_with_nonce).await,
        RuleCode::Claims
    );

    let at_jwt_no_scope = token_with(|c| {
        c.remove("scope");
    });
    assert_eq!(
        refused_by(&v_dual, &at_jwt_no_scope).await,
        RuleCode::Claims
    );
}
