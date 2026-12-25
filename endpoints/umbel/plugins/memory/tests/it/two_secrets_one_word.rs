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
