//! A token whose middle an earlier pattern masks is masked whole.
use crate::support;
use serde_json::json;
use support::*;

#[tokio::test]
async fn the_rest_of_a_token_an_earlier_mask_cut_is_masked() {
    let fx = Fx::new();
    let text = "Authorization: Bearer AKIAQWERTYUIOPASDFGH.zyxwvutsrqponmlk then more";
    let result = fx
        .person("memory-remember", fact("staging login", text, json!({})))
        .await;
    let id = data(&result)["id"].as_str().unwrap().to_owned();
    let stored = fx.record(&id).await["text"].as_str().unwrap().to_owned();
    assert!(
        !stored.contains("zyxwvutsrqponmlk"),
        "{text} was stored as {stored}"
    );
    assert!(stored.ends_with(" then more"), "{stored}");
}
