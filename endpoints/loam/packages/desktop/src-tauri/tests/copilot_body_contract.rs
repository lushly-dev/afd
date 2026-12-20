//! #5447's paired contract, the desktop half: every case in the shared, offline
//! `endpoints/loam/packages/manifest/test/fixtures/copilot-body-contract-cases.json`, which the hosted relay's
//! `host/src/copilot-body-contract.test.ts` runs too. Each body is forwarded exactly as the fixture says or refused
//! whole (no `reasoning_effort`, provider tools, files or URLs), and a provider's refusal of a reasoning model's
//! function tools ends the stream with its status and `MODEL_REFUSED`, never its body. Every request and response is
//! invented; the provider is a loopback server in this process.

use loam_desktop::models::{BODY_REFUSED, Emit, Kind, Models, Provider, REFUSED, checked_body};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Deserialize)]
struct Expect {
    outcome: String,
    sent: Option<Value>,
}

#[derive(Deserialize)]
struct BodyCase {
    name: String,
    kind: Kind,
    body: Value,
    expect: Expect,
}

#[derive(Deserialize)]
struct RefusalExpect {
    code: String,
    #[serde(rename = "upstreamStatus")]
    upstream_status: u16,
}

#[derive(Deserialize)]
struct RefusalCase {
    name: String,
    status: u16,
    body: String,
    #[serde(rename = "mustNotEcho")]
    must_not_echo: Vec<String>,
    expect: RefusalExpect,
}

#[derive(Deserialize)]
struct Fixture {
    #[serde(rename = "configuredModel")]
    configured_model: String,
    bodies: Vec<BodyCase>,
    refusals: Vec<RefusalCase>,
}

fn fixture() -> Fixture {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../manifest/test/fixtures/copilot-body-contract-cases.json");
    let raw = std::fs::read_to_string(&path).expect("read copilot-body-contract-cases.json");
    serde_json::from_str(&raw).expect("parse copilot-body-contract-cases.json")
}

#[test]
fn p5_a3_the_shared_body_contract_holds_case_for_case() {
    let fixture = fixture();
    for kind in [Kind::Openai, Kind::OpenaiCompatible, Kind::Anthropic] {
        let cases: Vec<_> = fixture.bodies.iter().filter(|c| c.kind == kind).collect();
        assert!(
            cases.iter().any(|c| c.expect.outcome == "sent"),
            "{kind:?} has no permitted control"
        );
        assert!(
            cases
                .iter()
                .filter(|c| c.expect.outcome == "refused")
                .count()
                > 5,
            "{kind:?} has too few refusals"
        );
    }
    for case in &fixture.bodies {
        let sent = checked_body(case.kind, &fixture.configured_model, case.body.clone());
        match case.expect.outcome.as_str() {
            "refused" => assert_eq!(sent.err(), Some(BODY_REFUSED), "{}", case.name),
            "sent" => {
                let bytes = sent.unwrap_or_else(|code| panic!("{}: {code}", case.name));
                let forwarded: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(Some(&forwarded), case.expect.sent.as_ref(), "{}", case.name);
            }
            other => panic!("{}: unknown outcome {other}", case.name),
        }
    }
}

/// A provider on 127.0.0.1 that answers every request with `response`, raw, and keeps the bodies it was sent.
async fn provider_answering(response: String, seen: Arc<Mutex<Vec<Vec<u8>>>>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut request = Vec::new();
            let mut buffer = vec![0u8; 65536];
            // Read the headers, then the body by its content-length.
            loop {
                let read = socket.read(&mut buffer).await.unwrap_or(0);
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
                let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let head = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                let length = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if request.len() >= end + 4 + length {
                    seen.lock()
                        .unwrap()
                        .push(request[end + 4..end + 4 + length].to_vec());
                    break;
                }
            }
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });
    port
}

#[tokio::test]
async fn p5_a3_a_reasoning_models_tool_refusal_ends_as_model_refused_with_its_status_alone() {
    let fixture = fixture();
    let control = fixture
        .bodies
        .iter()
        .find(|c| c.kind == Kind::OpenaiCompatible && c.expect.outcome == "sent")
        .expect("a permitted openai-compatible control");
    assert!(!fixture.refusals.is_empty());
    for (index, case) in fixture.refusals.iter().enumerate() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let response = format!(
            "HTTP/1.1 {} Refused\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{}",
            case.status,
            case.body.len(),
            case.body
        );
        let port = provider_answering(response, seen.clone()).await;
        let events = Arc::new(Mutex::new(Vec::<Value>::new()));
        let heard = events.clone();
        let emit: Emit = Arc::new(move |event| heard.lock().unwrap().push(event));
        let models = Models::new(Ok(vec![Provider {
            id: "local".into(),
            kind: Kind::OpenaiCompatible,
            model: fixture.configured_model.clone(),
            endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
            key: None,
        }]));
        let stream = models
            .send("local", control.body.clone(), 100 + index as u64, emit)
            .await
            .unwrap_or_else(|code| panic!("{}: {code}", case.name));
        for _ in 0..500 {
            if events.lock().unwrap().iter().any(|e| e["done"] == true) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(case.expect.code, REFUSED, "{}", case.name);
        let events = events.lock().unwrap().clone();
        assert_eq!(
            events,
            vec![
                json!({ "stream": stream, "status": case.expect.upstream_status }),
                json!({ "stream": stream, "done": true, "status": case.expect.upstream_status, "code": case.expect.code }),
            ],
            "{}",
            case.name
        );
        let text = serde_json::to_string(&events).unwrap();
        for fragment in &case.must_not_echo {
            assert!(
                !text.contains(fragment.as_str()),
                "{}: echoed {fragment}",
                case.name
            );
        }
        // The permitted control reached the provider as the fixture's sent body.
        let bodies: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|bytes| serde_json::from_slice(bytes).unwrap())
            .collect();
        assert_eq!(bodies.len(), 1, "{}", case.name);
        assert_eq!(
            Some(&bodies[0]),
            control.expect.sent.as_ref(),
            "{}",
            case.name
        );
    }
}
