//! A credential whose key a token's mask took in is masked too.
use crate::support;
use serde_json::json;
use support::*;

const PASSWORD: &str = "hunter2hunter2";

#[tokio::test]
async fn a_credential_after_a_token_that_took_in_its_key_is_masked() {
    for text in [
        format!("bearer zyxwvutsrqponmlkjihg.password: {PASSWORD}"),
        format!("sk-abcdefghijklmnopqrstuvwx-password: {PASSWORD}"),
        format!("xoxb-1234567890-abcdefghij-secret: {PASSWORD}"),
    ] {
        let fx = Fx::new();
        let result = fx
            .person("memory-remember", fact("staging login", &text, json!({})))
            .await;
        let id = data(&result)["id"].as_str().unwrap().to_owned();
        let stored = fx.record(&id).await["text"].as_str().unwrap().to_owned();
        assert!(!stored.contains(PASSWORD), "{text} was stored as {stored}");
    }
}
