//! Two secrets with no space between them are both masked (#5744).
use crate::support;
use serde_json::json;
use support::*;

const TOKEN: &str = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
const PASSWORD: &str = "hunter2hunter2";

async fn stored(text: &str) -> String {
    let fx = Fx::new();
    let result = fx
        .person("memory-remember", fact("staging login", text, json!({})))
        .await;
    let id = data(&result)["id"].as_str().unwrap().to_owned();
    fx.record(&id).await["text"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn a_password_and_a_token_with_a_space_between_are_masked() {
    let text = stored(&format!("password={PASSWORD} token={TOKEN}")).await;
    assert!(!text.contains(PASSWORD) && !text.contains(TOKEN), "{text}");
}

#[tokio::test]
async fn a_password_and_a_token_with_an_ampersand_between_are_masked() {
    let text = stored(&format!("password={PASSWORD}&token={TOKEN}")).await;
    assert!(!text.contains(TOKEN), "{text}");
    assert!(!text.contains(PASSWORD), "the password was stored: {text}");
}

/// The second secret is the field after a masked one (#5956).
#[tokio::test]
async fn a_password_after_a_token_is_masked() {
    for text in [
        format!("token={TOKEN}&password={PASSWORD}"),
        format!("{{\"token\":\"{TOKEN}\",\"password\":\"{PASSWORD}\"}}"),
        format!("{{\"token\":\"{TOKEN}\",\"password\": \"{PASSWORD}\"}}"),
        format!("token=abcdefgh1234;password= {PASSWORD}"),
    ] {
        let text = stored(&text).await;
        assert!(!text.contains(PASSWORD), "the password was stored: {text}");
    }
}

#[tokio::test]
async fn a_credential_between_two_others_is_masked() {
    for (text, want) in [
        (
            format!(
                "{{\"password\":\"first-{PASSWORD}\",\"secret\":\"{PASSWORD}\",\"token\":\"{TOKEN}\"}}"
            ),
            "{\"[REDACTED:credential-assignment]\",\"[REDACTED:credential-assignment][REDACTED:github-token]\"}",
        ),
        (
            format!("token={TOKEN}&password={PASSWORD}&api_key={TOKEN}&page=2"),
            "token=[REDACTED:github-token]&[REDACTED:credential-assignment][REDACTED:github-token]&page=2",
        ),
        (
            format!("password={TOKEN}:{PASSWORD}:{TOKEN}"),
            "password=[REDACTED:github-token][REDACTED:github-token]",
        ),
    ] {
        assert_eq!(stored(&text).await, want, "{text}");
    }
}

#[tokio::test]
async fn a_field_after_a_token_that_is_no_credential_is_kept() {
    let text = format!("https://h/cb?token={TOKEN}&state=overview&token_type=bearer-token");
    assert_eq!(
        stored(&text).await,
        "https://h/cb?token=[REDACTED:github-token]&state=overview&token_type=bearer-token"
    );
}
