//! The rest of a value joined to a mask is masked with it, before or after it (#5833), and so is
//! a second secret of the same match after it, while a URL's host and the next field of compact
//! JSON or a query string stay readable.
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
async fn the_rest_of_a_value_after_a_mask_is_masked() {
    for (text, rest) in [
        (
            "api_key=AKIAQWERTYUIOPASDFGH:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".to_owned(),
            "wJalrXUtnFEMI",
        ),
        (format!("password={TOKEN}:{PASSWORD}"), PASSWORD),
    ] {
        let stored = stored(&text).await;
        assert!(!stored.contains(rest), "{text} was stored as {stored}");
        assert!(
            !stored.contains("AKIAQWERTYUIOP") && !stored.contains(TOKEN),
            "{stored}"
        );
    }
}

#[tokio::test]
async fn the_start_of_a_value_before_a_mask_is_masked() {
    let text = format!("password={PASSWORD}-sk-abcdefghijklmnopqrstuvwx");
    let stored = stored(&text).await;
    assert!(!stored.contains(PASSWORD), "{text} was stored as {stored}");
    assert!(!stored.contains("abcdefghijklmnopqrstuvwx"), "{stored}");
}

#[tokio::test]
async fn a_host_and_the_next_field_stay_readable() {
    for (text, kept) in [
        (
            format!("https://x-access-token:{TOKEN}@github.com/o/r.git"),
            "@github.com/o/r.git",
        ),
        (
            format!(r#"{{"token":"{TOKEN}","name":"bob"}}"#),
            r#","name":"bob"}"#,
        ),
        (format!("https://h/?token={TOKEN}&user=bob"), "&user=bob"),
    ] {
        let once = stored(&text).await;
        assert!(!once.contains(TOKEN), "{once}");
        assert!(once.ends_with(kept), "{text} was stored as {once}");
        assert_eq!(stored(&once).await, once, "a second pass changed {once}");
    }
}

#[tokio::test]
async fn a_password_before_a_token_in_compact_json_is_masked() {
    for text in [
        format!(
            r#"{{"user":"bob","password":"{PASSWORD}","token":"{TOKEN}","region":"eu-west-1"}}"#
        ),
        format!("{{'user':'bob','password':'{PASSWORD}','token':'{TOKEN}'}}"),
        format!("user=bob;password={PASSWORD};token={TOKEN};region=eu"),
    ] {
        let stored = stored(&text).await;
        assert!(!stored.contains(PASSWORD), "{text} was stored as {stored}");
        assert!(!stored.contains(TOKEN), "{stored}");
        assert!(stored.contains("bob"), "{stored}");
    }
}

#[tokio::test]
async fn ordinary_json_and_config_keep_their_other_fields_readable() {
    let slack = "xoxb-1234567890-abcdefghij";
    for (text, want) in [
        (
            format!(r#"{{"user":"bob","password":"{PASSWORD}","token":"{TOKEN}","region":"eu-west-1"}}"#),
            r#"{"user":"bob","[REDACTED:credential-assignment]","token":"[REDACTED:github-token]","region":"eu-west-1"}"#.to_owned(),
        ),
        (
            format!(r#"{{"db":{{"host":"db.internal","port":5432,"password":"{PASSWORD}"}},"slack":{{"token":"{slack}","channel":"ops"}}}}"#),
            r#"{"db":{"host":"db.internal","port":5432,"[REDACTED:credential-assignment]"},"slack":{"token":"[REDACTED:slack-token]","channel":"ops"}}"#.to_owned(),
        ),
        (
            format!("user: bob\npassword: {PASSWORD}\ntoken: {TOKEN}\nregion: eu-west-1"),
            "user: bob\n[REDACTED:credential-assignment]\ntoken: [REDACTED:github-token]\nregion: eu-west-1".to_owned(),
        ),
        (
            format!("USER=bob\nPASSWORD={PASSWORD}\nGITHUB_TOKEN={TOKEN}\nREGION=eu-west-1"),
            "USER=bob\n[REDACTED:credential-assignment]\nGITHUB_TOKEN=[REDACTED:github-token]\nREGION=eu-west-1".to_owned(),
        ),
        (
            format!("[db]\nhost = db.internal\npassword = \"{PASSWORD}\"\n[github]\ntoken = \"{TOKEN}\"\nowner = \"lushly\""),
            "[db]\nhost = db.internal\n[REDACTED:credential-assignment]\n[github]\ntoken = \"[REDACTED:github-token]\"\nowner = \"lushly\"".to_owned(),
        ),
        (
            format!("2026-12-25T10:00:00Z INFO login user=bob password={PASSWORD} token={TOKEN} ok=true"),
            "2026-12-25T10:00:00Z INFO login user=bob [REDACTED:credential-assignment] token=[REDACTED:github-token] ok=true".to_owned(),
        ),
        (
            format!("https://api.example.com/v1?user=bob&password={PASSWORD}&token={TOKEN}&page=2"),
            "https://api.example.com/v1?user=bob&[REDACTED:credential-assignment]&page=2".to_owned(),
        ),
    ] {
        assert_eq!(stored(&text).await, want, "{text}");
    }
}

#[tokio::test]
async fn a_quoted_password_before_a_token_is_masked_to_its_closing_quote() {
    for (text, want) in [
        (
            format!(r#"{{"user":"bob","password":"hun;ter&2,x'y","token":"{TOKEN}","region":"eu"}}"#),
            r#"{"user":"bob","[REDACTED:credential-assignment]","token":"[REDACTED:github-token]","region":"eu"}"#.to_owned(),
        ),
        (
            format!(r#"{{"user":"bob","password":"hun\"ter&2x","token":"{TOKEN}","region":"eu"}}"#),
            r#"{"user":"bob","[REDACTED:credential-assignment]","token":"[REDACTED:github-token]","region":"eu"}"#.to_owned(),
        ),
        (
            format!(r#"{{'user':'bob','password':'hun"ter&2;x','token':'{TOKEN}','region':'eu'}}"#),
            "{'user':'bob','[REDACTED:credential-assignment]','token':'[REDACTED:github-token]','region':'eu'}".to_owned(),
        ),
        (
            format!(r#"user=bob&password="hunter2&more&token={TOKEN}&page=2"#),
            "user=bob&[REDACTED:credential-assignment]&page=2".to_owned(),
        ),
        (
            format!("Bob's password=hunter2hunter2&token={TOKEN} isn't stored, it's fine"),
            "Bob's [REDACTED:credential-assignment] isn't stored, it's fine".to_owned(),
        ),
        (
            format!("note: it's 'quoted' password: 'hunter2,hunter2';token={TOKEN} and Bob's 'other' text"),
            "note: it's 'quoted' [REDACTED:credential-assignment]'[REDACTED:credential-assignment] and Bob's 'other' text".to_owned(),
        ),
    ] {
        assert_eq!(stored(&text).await, want, "{text}");
    }
}

#[tokio::test]
async fn a_password_after_a_token_is_masked() {
    for (text, want) in [
        (
            format!(r#"{{"token":"{TOKEN}","password":"{PASSWORD}","name":"bob"}}"#),
            r#"{"token":"[REDACTED:github-token]","[REDACTED:credential-assignment]","name":"bob"}"#.to_owned(),
        ),
        (
            format!(r#"{{"token":"{TOKEN}","password":"pass,word;x","name":"bob"}}"#),
            r#"{"token":"[REDACTED:github-token]","[REDACTED:credential-assignment]","name":"bob"}"#.to_owned(),
        ),
        (
            format!("https://h/?token={TOKEN}&password={PASSWORD}&secret=swordfish99&user=bob"),
            "https://h/?token=[REDACTED:github-token]&[REDACTED:credential-assignment]&[REDACTED:credential-assignment]&user=bob".to_owned(),
        ),
    ] {
        let once = stored(&text).await;
        assert_eq!(once, want, "{text}");
        assert_eq!(stored(&once).await, once, "a second pass changed {once}");
    }
}

#[tokio::test]
async fn a_quoted_value_after_a_token_is_masked_to_its_closing_quote() {
    for (text, want) in [
        (
            format!(r#"{{"password":"{TOKEN}/more;rest","region":"eu"}}"#),
            r#"{"password":"[REDACTED:github-token]","region":"eu"}"#.to_owned(),
        ),
        (
            format!("password: '{TOKEN},more&rest' and more"),
            "password: '[REDACTED:github-token]' and more".to_owned(),
        ),
        (
            format!(r#"{{"password":"{TOKEN}","region":"eu"}}"#),
            r#"{"password":"[REDACTED:github-token]","region":"eu"}"#.to_owned(),
        ),
    ] {
        assert_eq!(stored(&text).await, want, "{text}");
    }
}
