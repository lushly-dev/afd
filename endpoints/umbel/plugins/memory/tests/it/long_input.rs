//! Masking a long run of tokens and marks is quick, and a long token is masked whole.
use crate::support;
use serde_json::json;
use std::time::{Duration, Instant};
use support::*;

#[tokio::test]
async fn a_long_run_of_marks_and_tokens_is_masked_quickly() {
    for unit in [
        "token=[REDACTED:jwt]&a=",
        "Bearer AKIAQWERTYUIOPASDFGH.",
        "sk-",
        "ghs_0123456789abcdefghijklmnopqrstuvwxyz-",
        "ghs_1234567_eyJabc.",
        "[REDACTED:",
        "password=hunter2hunter2&ghp_0123456789abcdefghijklmnopqrstuvwxyz&",
        "&password=hunter2hunter2",
        "\"token\": \"ghp_0123456789abcdefghijklmnopqrstuvwxyz\", \"password\": \"hunter2hunter2\", ",
        "token=abcdefgh;password= ",
        "token=",
    ] {
        // A unit of fields follows one token, so one match holds a long run of them beside it.
        let mut text = String::new();
        if unit.starts_with('&') {
            text.push_str("token=ghp_0123456789abcdefghijklmnopqrstuvwxyz");
        }
        while text.len() < 48 * 1024 {
            text.push_str(unit);
        }
        let input = json!({
            "version": 1,
            "harness": { "name": "claude-code", "version": "2.1.309" },
            "event": "session-end",
            "session": "s-1",
            "project": "afd",
            "idempotencyKey": "claude-code:s-1:w0:p0",
            "captureKey": "claude-code:s-1:w0",
            "window": 0,
            "episodes": [{
                "subject": "A long window",
                "text": text,
                "startedAt": "2026-01-01T02:00:00+02:00",
                "part": 0,
                "turns": [0, 1],
            }],
        });
        let fx = Fx::new();
        let started = Instant::now();
        let result = fx.person("memory-capture", input).await;
        let took = started.elapsed();
        data(&result);
        // Masking takes milliseconds here; the bound is for a busy runner.
        assert!(
            took < Duration::from_secs(10),
            "{unit}: the capture took {took:?}"
        );
    }
}

#[tokio::test]
async fn a_stateless_token_with_a_long_segment_is_masked_whole() {
    let segment = |n: usize| format!("eyJ{}", "a1_-".repeat(n / 4));
    for long in [1025, 5000, 15_000] {
        for at in 0..3 {
            let mut parts = [segment(40), segment(120), segment(40)];
            parts[at] = segment(long);
            let token = format!("ghs_{}", parts.join("."));
            let fx = Fx::new();
            let text = format!("token: {token} then more");
            let result = fx
                .person("memory-remember", fact("a long token", &text, json!({})))
                .await;
            let id = data(&result)["id"].as_str().unwrap().to_owned();
            assert_eq!(
                fx.record(&id).await["text"],
                "token: [REDACTED:github-token] then more",
                "a segment of {long} at {at}"
            );
        }
    }
}
