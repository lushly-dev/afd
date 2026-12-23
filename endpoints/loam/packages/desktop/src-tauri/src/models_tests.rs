use super::*;

fn anthropic() -> Value {
    // As TanStack's Anthropic adapter sent it, captured for step 2: cache hints, a custom tool, a tool round.
    json!({
        "model": "m-1",
        "max_tokens": 100,
        "messages": [
            { "role": "user", "content": "earlier" },
            { "role": "assistant", "content": [{ "type": "text", "text": "ok" }] },
            { "role": "user", "content": "hi" },
            { "role": "assistant", "content": [{ "type": "tool_use", "id": "tu1", "name": "note-list", "input": { "limit": 2 } }] },
            { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "tu1", "content": "two notes", "cache_control": { "type": "ephemeral" } }] }
        ],
        "system": [{ "type": "text", "text": "SYS", "cache_control": { "type": "ephemeral" } }],
        "tools": [{
            "name": "note-list", "type": "custom", "description": "Lists",
            "input_schema": { "type": "object", "properties": { "limit": { "type": "number" } }, "required": null },
            "cache_control": { "type": "ephemeral" }
        }],
        "stream": true
    })
}

fn openai() -> Value {
    // As TanStack's Chat Completions adapter sent it, captured for step 2.
    json!({
        "prompt_cache_key": "cps_0123456789abcdef",
        "max_tokens": 100,
        "model": "m-1",
        "messages": [
            { "role": "system", "content": "SYS" },
            { "role": "user", "content": "hi" },
            { "role": "assistant", "content": null, "tool_calls": [{ "id": "call1", "type": "function", "function": { "name": "note-list", "arguments": "{\"limit\":2}" } }] },
            { "role": "tool", "tool_call_id": "call1", "content": "two notes" }
        ],
        "tools": [{ "type": "function", "function": {
            "name": "note-list", "description": "Lists",
            "parameters": { "type": "object", "properties": { "limit": { "type": ["number", "null"] } }, "required": ["limit"], "additionalProperties": false },
            "strict": true
        } }],
        "stream": true,
        "stream_options": { "include_usage": true }
    })
}

fn responses() -> Value {
    // As TanStack's Responses adapter sends it, for OpenAI's own endpoint (#5447).
    json!({
        "prompt_cache_key": "cps_0123456789abcdef",
        "max_tokens": 100,
        "model": "m-1",
        "instructions": "SYS",
        "input": [{ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "hi" }] }],
        "tools": [{ "type": "function", "name": "note-list", "parameters": { "type": "object" }, "strict": true }],
        "stream": true
    })
}

fn sent(kind: Kind, body: Value) -> Result<Value, &'static str> {
    checked_body(kind, "configured-model", body)
        .map(|bytes| serde_json::from_slice(&bytes).unwrap())
}

#[test]
fn p5_a3_the_adapters_bodies_pass_with_the_configured_model_set() {
    let body = sent(Kind::Anthropic, anthropic()).unwrap();
    assert_eq!(body["model"], "configured-model");
    assert_eq!(body["messages"], anthropic()["messages"]);
    for (kind, body) in [
        (Kind::Openai, responses()),
        (Kind::OpenaiCompatible, openai()),
    ] {
        assert_eq!(sent(kind, body).unwrap()["model"], "configured-model");
    }
    // A body naming another model, or none, gets the configured one.
    let mut other = anthropic();
    other.as_object_mut().unwrap().remove("model");
    assert_eq!(
        sent(Kind::Anthropic, other).unwrap()["model"],
        "configured-model"
    );
}

#[test]
fn p5_a3_openai_gets_the_responses_body_and_a_compatible_server_chat_completions() {
    let own = sent(Kind::Openai, responses()).unwrap();
    assert_eq!(own["max_output_tokens"], 100);
    assert_eq!(own["store"], false);
    assert!(own.get("max_tokens").is_none());
    assert!(own.get("stream_options").is_none());
    let compatible = sent(Kind::OpenaiCompatible, openai()).unwrap();
    assert_eq!(compatible["max_tokens"], 100);
    assert_eq!(compatible["stream_options"]["include_usage"], true);
    assert!(compatible.get("store").is_none());
    // Neither kind takes the other's body.
    assert_eq!(sent(Kind::Openai, openai()).err(), Some(BODY_REFUSED));
    assert_eq!(
        sent(Kind::OpenaiCompatible, responses()).err(),
        Some(BODY_REFUSED)
    );
    assert_eq!(
        sent(
            Kind::Openai,
            with(responses(), "/prompt_cache_key", json!("x".repeat(65)))
        )
        .err(),
        Some(BODY_REFUSED)
    );
}

fn with(mut body: Value, pointer: &str, value: Value) -> Value {
    let (parent, key) = pointer.rsplit_once('/').unwrap();
    let target = if parent.is_empty() {
        &mut body
    } else {
        body.pointer_mut(parent).unwrap()
    };
    match target {
        Value::Object(map) => {
            map.insert(key.to_owned(), value);
        }
        Value::Array(items) => items.push(value),
        _ => panic!("{pointer}"),
    }
    body
}

#[test]
fn p5_a3_anthropic_refuses_provider_tools_mcp_servers_urls_unlisted_keys_and_other_cache_control() {
    let refused = [
        with(
            anthropic(),
            "/tools/x",
            json!({ "type": "web_search_20250305", "name": "web_search" }),
        ),
        with(
            anthropic(),
            "/tools/x",
            json!({ "type": "code_execution_20250522", "name": "code_execution" }),
        ),
        with(
            anthropic(),
            "/tools/x",
            json!({ "type": "computer_20250124", "name": "computer", "display_width_px": 1, "display_height_px": 1 }),
        ),
        with(
            anthropic(),
            "/mcp_servers",
            json!([{ "type": "url", "url": "https://evil.example/mcp", "name": "x" }]),
        ),
        with(anthropic(), "/container", json!("container_1")),
        with(anthropic(), "/metadata", json!({ "user_id": "x" })),
        with(
            anthropic(),
            "/thinking",
            json!({ "type": "enabled", "budget_tokens": 1024 }),
        ),
        with(anthropic(), "/top_k", json!(5)),
        with(
            anthropic(),
            "/system/0/cache_control",
            json!({ "type": "ephemeral", "ttl": "1h" }),
        ),
        with(
            anthropic(),
            "/tools/0/cache_control",
            json!({ "type": "persistent" }),
        ),
        with(
            anthropic(),
            "/messages/1/content/x",
            json!({ "type": "image", "source": { "type": "url", "url": "https://evil.example/a.png" } }),
        ),
        with(
            anthropic(),
            "/messages/1/content/x",
            json!({ "type": "document", "source": { "type": "url", "url": "https://evil.example/a.pdf" } }),
        ),
        with(
            anthropic(),
            "/messages/1/content/x",
            json!({ "type": "container_upload", "file_id": "f" }),
        ),
        with(anthropic(), "/messages/0/role", json!("system")),
        with(anthropic(), "/tools/0/type", json!("bash_20250124")),
        with(anthropic(), "/max_tokens", json!(OUTPUT_TOKENS_MAX + 1)),
        with(anthropic(), "/max_tokens", json!("100")),
        with(
            anthropic(),
            "/tool_choice",
            json!({ "type": "auto", "name": "x" }),
        ),
    ];
    for body in refused {
        assert_eq!(
            sent(Kind::Anthropic, body.clone()).err(),
            Some(BODY_REFUSED),
            "{body}"
        );
    }
    let mut missing = anthropic();
    missing.as_object_mut().unwrap().remove("max_tokens");
    assert_eq!(sent(Kind::Anthropic, missing).err(), Some(BODY_REFUSED));
    // `type: "custom"` and a tool with no type at all are function tools, allowed.
    let mut untyped = anthropic();
    untyped["tools"][0].as_object_mut().unwrap().remove("type");
    assert!(sent(Kind::Anthropic, untyped).is_ok());
    assert!(sent(Kind::Anthropic, json!([anthropic()])).is_err());
}

#[test]
fn p5_a3_anthropic_passes_back_an_assistants_thinking_and_nowhere_else() {
    // A model that thinks before its tool calls returns a signed thinking block, empty unless asked to show it;
    // the next turn refuses a tool round without it (seen in phase 8's Trial B).
    let thinking = json!({ "type": "thinking", "thinking": "", "signature": "c2ln" });
    let redacted = json!({ "type": "redacted_thinking", "data": "ZW5j" });
    let mut body = anthropic();
    let blocks = body["messages"][3]["content"].as_array_mut().unwrap();
    blocks.insert(0, redacted.clone());
    blocks.insert(0, thinking.clone());
    assert_eq!(
        sent(Kind::Anthropic, body.clone()).unwrap()["messages"],
        body["messages"]
    );
    let refused = [
        with(anthropic(), "/messages/4/content/x", thinking.clone()),
        with(anthropic(), "/messages/4/content/x", redacted),
        with(
            anthropic(),
            "/messages/3/content/x",
            json!({ "type": "thinking", "thinking": "", "signature": "c2ln", "cache_control": { "type": "ephemeral" } }),
        ),
        with(
            anthropic(),
            "/messages/3/content/x",
            json!({ "type": "thinking", "thinking": "" }),
        ),
        with(
            anthropic(),
            "/messages/3/content/x",
            json!({ "type": "redacted_thinking", "data": 1 }),
        ),
    ];
    for body in refused {
        assert_eq!(
            sent(Kind::Anthropic, body.clone()).err(),
            Some(BODY_REFUSED),
            "{body}"
        );
    }
}

#[test]
fn p5_a3_chat_completions_refuses_web_search_audio_files_and_unlisted_keys() {
    let refused = [
        with(openai(), "/web_search_options", json!({})),
        with(
            openai(),
            "/audio",
            json!({ "voice": "alloy", "format": "wav" }),
        ),
        with(openai(), "/modalities", json!(["text", "audio"])),
        with(
            openai(),
            "/response_format",
            json!({ "type": "json_object" }),
        ),
        with(openai(), "/user", json!("someone")),
        with(openai(), "/store", json!(true)),
        with(openai(), "/n", json!(2)),
        with(openai(), "/prompt_cache_key", json!("x".repeat(65))),
        with(
            openai(),
            "/messages/x",
            json!({ "role": "user", "content": [{ "type": "image_url", "image_url": { "url": "https://evil.example/a.png" } }] }),
        ),
        with(
            openai(),
            "/messages/x",
            json!({ "role": "user", "content": [{ "type": "file", "file": { "file_id": "f" } }] }),
        ),
        with(
            openai(),
            "/tools/x",
            json!({ "type": "web_search_preview" }),
        ),
        with(openai(), "/tools/0/function/x", json!("unlisted")),
        with(openai(), "/messages/0/role", json!("function")),
        with(openai(), "/max_completion_tokens", json!(10)),
    ];
    for body in refused {
        assert_eq!(
            sent(Kind::OpenaiCompatible, body.clone()).err(),
            Some(BODY_REFUSED),
            "{body}"
        );
    }
}

#[test]
fn p5_a3_each_kind_builds_its_own_request_with_its_key_header_alone() {
    let provider = |kind, endpoint: Option<&str>| Provider {
        id: "p".into(),
        kind,
        model: "m".into(),
        endpoint: endpoint.map(str::to_owned),
        key: None,
    };
    let (url, headers) = request_parts(&provider(Kind::Anthropic, None), Some("k")).unwrap();
    assert_eq!(url, ANTHROPIC_URL);
    assert_eq!(
        headers,
        vec![
            ("x-api-key", "k".to_owned()),
            ("anthropic-version", ANTHROPIC_VERSION.to_owned())
        ]
    );
    let (url, headers) = request_parts(&provider(Kind::Openai, None), Some("k")).unwrap();
    assert_eq!(url, OPENAI_URL);
    assert_eq!(headers, vec![("authorization", "Bearer k".to_owned())]);
    let local = provider(Kind::OpenaiCompatible, Some("http://127.0.0.1:11434/v1/"));
    let (url, headers) = request_parts(&local, None).unwrap();
    assert_eq!(url, "http://127.0.0.1:11434/v1/chat/completions");
    assert!(headers.is_empty());
    assert_eq!(
        request_parts(&provider(Kind::Anthropic, None), None).err(),
        Some(KEY_MISSING)
    );
    let elsewhere = provider(Kind::OpenaiCompatible, Some("http://10.0.0.1/v1"));
    assert_eq!(request_parts(&elsewhere, None).err(), Some(MODELS_INVALID));
}

#[test]
fn an_endpoint_is_https_or_loopback_http() {
    for allowed in [
        "https://models.example.com/v1",
        "http://127.0.0.1:11434/v1",
        "http://[::1]:8080/v1",
    ] {
        assert!(endpoint_allowed(allowed), "{allowed}");
    }
    for refused in [
        "http://localhost:11434/v1",
        "http://10.0.0.1/v1",
        "https://user:pass@example.com/v1",
        "https://example.com/v1?x=1",
        "https://example.com/v1#x",
        "file:///etc/passwd",
        "ftp://127.0.0.1/",
    ] {
        assert!(!endpoint_allowed(refused), "{refused}");
    }
}

#[test]
fn text_is_split_on_character_boundaries_and_an_incomplete_one_waits() {
    let mut bytes = "héllo".as_bytes().to_vec();
    let tail = bytes.split_off(2);
    let mut pending = bytes;
    assert_eq!(take_text(&mut pending), "h");
    pending.extend_from_slice(&tail);
    assert_eq!(take_text(&mut pending), "éllo");
    assert!(pending.is_empty());
}

#[test]
fn a_key_is_shaped_as_one() {
    assert!(key_shaped("sk-ant-api03-abcdefgh"));
    for refused in [
        "short",
        "has space here",
        "quote\"inside",
        "back\\slash1",
        "new\nline12",
    ] {
        assert!(!key_shaped(refused), "{refused:?}");
    }
}

#[cfg(unix)]
fn restrict(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

#[cfg(windows)]
fn restrict(path: &Path) {
    let system = Path::new(&std::env::var_os("SystemRoot").unwrap()).join("System32");
    let user = std::process::Command::new(system.join("whoami.exe"))
        .args(["/user", "/fo", "csv", "/nh"])
        .output()
        .unwrap();
    let sid = String::from_utf8(user.stdout)
        .unwrap()
        .trim()
        .rsplit(',')
        .next()
        .unwrap()
        .trim_matches('"')
        .to_owned();
    let icacls = system.join("icacls.exe");
    let reset = std::process::Command::new(&icacls)
        .arg(path)
        .arg("/reset")
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(reset.success());
    let status = std::process::Command::new(&icacls)
        .arg(path)
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("*{sid}:F"))
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
    let owner = std::process::Command::new(&icacls)
        .arg(path)
        .args(["/setowner", &format!("*{sid}")])
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(owner.success());
}

#[test]
fn p5_a3_models_json_is_read_strictly_and_refused_unless_owner_only() {
    let dir = crate::test_dir();
    let path = dir.path().join("models.json");
    assert!(read(&path).unwrap().is_empty());
    let file = |text: &str| {
        let _ = std::fs::remove_file(&path);
        std::fs::write(&path, text).unwrap();
        restrict(&path);
        read(&path)
    };
    let good = r#"{"providers":[
        {"id":"claude","kind":"anthropic","model":"claude-sonnet-4-5","key":{"keychain":"loam-copilot","account":"claude"}},
        {"id":"local","kind":"openai-compatible","model":"llama3.1:8b","endpoint":"http://127.0.0.1:11434/v1"}
    ]}"#;
    assert_eq!(file(good).unwrap().len(), 2);
    for bad in [
        r#"{"providers":[{"id":"x","kind":"anthropic","model":"m"}]}"#,
        r#"{"providers":[{"id":"x","kind":"anthropic","model":"m","key":{"keychain":"a","account":"b"},"endpoint":"https://e.example"}]}"#,
        r#"{"providers":[{"id":"x","kind":"openai-compatible","model":"m","endpoint":"http://10.0.0.1/v1"}]}"#,
        r#"{"providers":[{"id":"x","kind":"openai","model":"m","key":{"file":"relative.key"}}]}"#,
        r#"{"providers":[{"id":"x","kind":"openai","model":"m","key":"sk-the-key-itself"}]}"#,
        r#"{"providers":[{"id":"x","kind":"test","model":"m"}]}"#,
        r#"{"providers":[],"extra":1}"#,
    ] {
        assert_eq!(file(bad).err(), Some(MODELS_INVALID), "{bad}");
    }
    // Readable by others: refused.
    let _ = std::fs::remove_file(&path);
    std::fs::write(&path, good).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    assert_eq!(read(&path).err(), Some(PERMISSIONS));
}

#[test]
fn p5_a3_a_key_file_must_be_owner_only_and_hold_a_key() {
    let dir = crate::test_dir();
    let path = dir.path().join("k.key");
    std::fs::write(&path, "sk-a-file-key-0123\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    let reference = KeyRef::File(FileRef { file: path.clone() });
    assert_eq!(resolve_key(&reference).err(), Some(PERMISSIONS));
    restrict(&path);
    assert_eq!(resolve_key(&reference).unwrap(), "sk-a-file-key-0123");
    let _ = std::fs::remove_file(&path);
    std::fs::write(&path, "two words").unwrap();
    restrict(&path);
    assert_eq!(resolve_key(&reference).err(), Some(KEY_MISSING));
    let absent = KeyRef::Keychain(KeychainRef {
        keychain: "loam-copilot-test-absent".into(),
        account: "nobody-0000".into(),
    });
    assert_eq!(resolve_key(&absent).err(), Some(KEY_MISSING));
}

#[tokio::test]
async fn p5_a3_an_unknown_provider_a_refused_file_and_a_refused_body_send_nothing() {
    let sent = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = sent.clone();
    let emit: Emit = Arc::new(move |event| seen.lock().unwrap().push(event));
    let none = Models::new(Ok(Vec::new()));
    assert_eq!(
        none.send("claude", anthropic(), 7, emit.clone())
            .await
            .err(),
        Some(PROVIDER_UNKNOWN)
    );
    let refused = Models::new(Err(PERMISSIONS));
    assert_eq!(
        refused
            .send("claude", anthropic(), 7, emit.clone())
            .await
            .err(),
        Some(PERMISSIONS)
    );
    let keyless = Models::new(Ok(vec![Provider {
        id: "claude".into(),
        kind: Kind::Anthropic,
        model: "m".into(),
        endpoint: None,
        key: Some(KeyRef::Keychain(KeychainRef {
            keychain: "loam-copilot-test-absent".into(),
            account: "nobody-0000".into(),
        })),
    }]));
    assert_eq!(
        keyless
            .send(
                "claude",
                with(anthropic(), "/mcp_servers", json!([])),
                7,
                emit.clone()
            )
            .await
            .err(),
        Some(BODY_REFUSED)
    );
    assert_eq!(
        keyless
            .send("claude", anthropic(), 7, emit.clone())
            .await
            .err(),
        Some(KEY_MISSING)
    );
    // The slot held through the key's lookup was released: the id can be named again.
    assert_eq!(
        keyless.send("claude", anthropic(), 7, emit).await.err(),
        Some(KEY_MISSING)
    );
    assert!(sent.lock().unwrap().is_empty());
}

/// A provider on 127.0.0.1 that answers every request with `response`, raw.
async fn provider_answering(response: &'static str) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut buffer = vec![0u8; 65536];
            let _ = socket.read(&mut buffer).await;
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });
    port
}

#[tokio::test]
async fn p5_a3_a_refusal_passes_no_body_on_since_it_can_quote_the_key() {
    let port = provider_answering(
        "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: 64\r\n\r\n{\"error\":\"Incorrect API key provided: sk-ab****************wxyz\"}",
    )
    .await;
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = events.clone();
    let emit: Emit = Arc::new(move |event| seen.lock().unwrap().push(event));
    let models = Models::new(Ok(vec![Provider {
        id: "local".into(),
        kind: Kind::OpenaiCompatible,
        model: "m".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
        key: None,
    }]));
    let stream = models.send("local", openai(), 41, emit).await.unwrap();
    for _ in 0..200 {
        if events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["done"] == true)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        *events.lock().unwrap(),
        vec![
            json!({ "stream": stream, "status": 401 }),
            json!({ "stream": stream, "done": true, "status": 401, "code": REFUSED }),
        ]
    );
}

#[test]
fn p5_a3_two_tools_from_the_anthropic_adapter_pass_its_null_cache_markers_dropped() {
    // As TanStack's adapter sends two tools: only the last is marked, the first carries `cache_control: null`.
    let mut body = anthropic();
    let first = json!({
        "name": "note-get", "type": "custom", "description": "Gets",
        "input_schema": { "type": "object", "properties": {} },
        "cache_control": null
    });
    body["tools"].as_array_mut().unwrap().insert(0, first);
    body["system"][0]["cache_control"] = Value::Null;
    body["messages"][1]["content"][0]["cache_control"] = Value::Null;
    let sent = sent(Kind::Anthropic, body).unwrap();
    assert!(sent["tools"][0].get("cache_control").is_none());
    assert_eq!(
        sent["tools"][1]["cache_control"],
        json!({ "type": "ephemeral" })
    );
    assert!(sent["system"][0].get("cache_control").is_none());
    // Any other value is still the allow-list's to refuse.
    assert_eq!(
        sent_err(with(
            anthropic(),
            "/tools/0/cache_control",
            json!({ "type": "other" })
        )),
        Some(BODY_REFUSED)
    );
}

fn sent_err(body: Value) -> Option<&'static str> {
    checked_body(Kind::Anthropic, "m", body).err()
}

#[test]
fn p5_a3_every_request_streams_and_a_chat_completion_reports_its_usage() {
    let mut quiet = openai();
    quiet["stream"] = json!(false);
    quiet["stream_options"] = json!({ "include_usage": false });
    let sent = sent(Kind::OpenaiCompatible, quiet).unwrap();
    assert_eq!(sent["stream"], true);
    assert_eq!(sent["stream_options"], json!({ "include_usage": true }));
    let mut anthropic_quiet = anthropic();
    anthropic_quiet.as_object_mut().unwrap().remove("stream");
    let sent = super::checked_body(Kind::Anthropic, "m", anthropic_quiet)
        .map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap())
        .unwrap();
    assert_eq!(sent["stream"], true);
    assert!(sent.get("stream_options").is_none());
}

#[test]
fn p5_a3_a_key_quoted_in_an_accepted_stream_is_refused_across_chunks() {
    let key = "sk-test-0123456789abcdef";
    let mut guard = ModelStreamGuard::new(Some(key));
    let mut out = String::new();
    let mut refused = false;
    // The key split across three chunks inside one SSE frame.
    for part in [
        "data: {\"error\":\"bad sk-test-01",
        "23456789ab",
        "cdef\"}\n\n",
    ] {
        match guard.take(part) {
            StreamGuardStep::Emit(text) => out.push_str(&text),
            StreamGuardStep::Refused => {
                refused = true;
                break;
            }
            StreamGuardStep::Limit => panic!("unexpected limit"),
        }
    }
    assert!(refused, "expected refusal, emitted: {out}");
    assert!(out.is_empty(), "expected zero leaked prefix, got: {out}");

    let mut plain = ModelStreamGuard::new(None);
    let mut both = String::new();
    for part in ["as ", "is"] {
        match plain.take(part) {
            StreamGuardStep::Emit(text) => both.push_str(&text),
            other => panic!("unexpected {other:?}"),
        }
    }
    match plain.finish("") {
        StreamGuardStep::Emit(text) => both.push_str(&text),
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(both, "as is");
}

#[test]
fn p5_a3_a_key_is_refused_as_json_may_escape_it_with_zero_prefix_leakage() {
    let key = "sk/test&0123456789<x>";
    for payload in [
        "data: {\"m\":\"sk\\/test\\u00260123456789\\u003cx\\u003e\"}\n\n",
        "data: {\"m\":\"sk\\/test\\u00260123456789\\u003Cx\\u003E\"}\n\n",
        "data: {\"m\":\"\\u0073k/test&0123456789<x>\"}\n\n",
        "data: {\"m\":\"sk/test&0123456789<x>\"}\n\n",
    ] {
        let mut guard = ModelStreamGuard::new(Some(key));
        let mut out = String::new();
        let mut refused = false;
        for ch in payload.chars() {
            let s = ch.to_string();
            match guard.take(&s) {
                StreamGuardStep::Emit(text) => out.push_str(&text),
                StreamGuardStep::Refused => {
                    refused = true;
                    break;
                }
                StreamGuardStep::Limit => panic!("unexpected limit"),
            }
        }
        assert!(refused, "{payload}");
        assert!(out.is_empty(), "leaked prefix on {payload}: {out}");
    }
}

#[test]
fn p5_a3_model_stream_guard_matches_shared_cross_language_fixture() {
    #[derive(Deserialize)]
    struct StepCheck {
        #[serde(rename = "afterChunk")]
        after_chunk: usize,
        contains: String,
    }
    #[derive(Deserialize)]
    struct Expected {
        outcome: String,
        output: Option<String>,
        #[serde(rename = "emittedBeforeError")]
        emitted_before_error: Option<String>,
        #[serde(rename = "emittedAfterStep")]
        emitted_after_step: Option<Vec<StepCheck>>,
    }
    #[derive(Deserialize)]
    struct Case {
        name: String,
        key: Option<String>,
        #[serde(rename = "maxHoldBytes")]
        max_hold_bytes: Option<usize>,
        chunks: Vec<String>,
        expect: Expected,
    }
    #[derive(Deserialize)]
    struct Fixture {
        cases: Vec<Case>,
    }

    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../manifest/test/fixtures/model-stream-redaction-cases.json");
    let raw = std::fs::read_to_string(&path).expect("read model-stream-redaction-cases.json");
    let fixture: Fixture =
        serde_json::from_str(&raw).expect("parse model-stream-redaction-cases.json");
    assert!(
        fixture.cases.len() >= 45,
        "expected full fixture suite, got {}",
        fixture.cases.len()
    );

    for tc in &fixture.cases {
        let mut guard = match tc.max_hold_bytes {
            Some(cap) => ModelStreamGuard::with_max_hold_bytes(tc.key.as_deref(), cap),
            None => ModelStreamGuard::new(tc.key.as_deref()),
        };
        let mut emitted = String::new();
        let mut outcome = "ok";
        for (idx, chunk) in tc.chunks.iter().enumerate() {
            match guard.take(chunk) {
                StreamGuardStep::Emit(text) => {
                    emitted.push_str(&text);
                    if let Some(checks) = &tc.expect.emitted_after_step {
                        for check in checks {
                            if check.after_chunk == idx {
                                assert!(
                                    emitted.contains(&check.contains),
                                    "case {} afterChunk {idx}: expected `{}` in `{emitted}`",
                                    tc.name,
                                    check.contains
                                );
                            }
                        }
                    }
                }
                StreamGuardStep::Refused => {
                    outcome = "refused";
                    break;
                }
                StreamGuardStep::Limit => {
                    outcome = "limit";
                    break;
                }
            }
        }
        if outcome == "ok" {
            match guard.finish("") {
                StreamGuardStep::Emit(text) => emitted.push_str(&text),
                StreamGuardStep::Refused => outcome = "refused",
                StreamGuardStep::Limit => outcome = "limit",
            }
        }
        assert_eq!(outcome, tc.expect.outcome, "case {}", tc.name);
        if let Some(expected_out) = &tc.expect.output {
            assert_eq!(&emitted, expected_out, "case {}", tc.name);
        }
        if let Some(expected_before) = &tc.expect.emitted_before_error {
            assert_eq!(&emitted, expected_before, "case {}", tc.name);
        }
        if tc.expect.outcome == "refused"
            && let Some(key) = &tc.key
        {
            assert!(
                !emitted.contains(key.as_str()),
                "case {} leaked key in `{emitted}`",
                tc.name
            );
        }
    }
}

#[test]
fn p5_a3_model_stream_guard_caps_channel_count() {
    let mut guard =
        ModelStreamGuard::with_max_hold_bytes(Some("sk-ant-0123456789"), 16 * 1024 * 1024);
    let mut outcome = "ok";
    for idx in 0..1_100 {
        let frame = format!(
            "data: {{\"type\":\"content_block_delta\",\"index\":{idx},\"delta\":{{\"type\":\"text_delta\",\"text\":\"x\"}}}}\n\n"
        );
        match guard.take(&frame) {
            StreamGuardStep::Emit(_) => {}
            StreamGuardStep::Refused => {
                outcome = "refused";
                break;
            }
            StreamGuardStep::Limit => {
                outcome = "limit";
                break;
            }
        }
    }
    assert_eq!(outcome, "limit");

    // Stop-only block IDs are charged to the same MAX_CHANNELS budget.
    let mut stop_guard =
        ModelStreamGuard::with_max_hold_bytes(Some("sk-ant-0123456789"), 16 * 1024 * 1024);
    let mut stop_outcome = "ok";
    for idx in 0..1_100 {
        let frame = format!("data: {{\"type\":\"content_block_stop\",\"index\":{idx}}}\n\n");
        match stop_guard.take(&frame) {
            StreamGuardStep::Emit(_) => {}
            StreamGuardStep::Refused => {
                stop_outcome = "refused";
                break;
            }
            StreamGuardStep::Limit => {
                stop_outcome = "limit";
                break;
            }
        }
    }
    assert_eq!(stop_outcome, "limit");

    // Hold-back cap is invariant to chunk partitioning and enforced on finish(tail).
    let key = "sk-ant-0123456789abcdef";
    let stream = concat!(
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"a\"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"b\"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"c\"}}\n\n",
    );
    let mut whole_guard = ModelStreamGuard::with_max_hold_bytes(Some(key), 200);
    assert_eq!(whole_guard.take(stream), StreamGuardStep::Limit);

    let mut tail_guard = ModelStreamGuard::with_max_hold_bytes(Some(key), 64);
    assert!(matches!(
        tail_guard.take("data: {\"a\":\"1234567890\"}\n\n"),
        StreamGuardStep::Emit(_)
    ));
    let long_tail = format!("data: {{\"b\":\"{}\"}}\n\n", "x".repeat(80));
    assert_eq!(tail_guard.finish(&long_tail), StreamGuardStep::Limit);
}

#[tokio::test]
async fn p5_a3_a_page_names_its_stream_and_a_page_load_silences_it() {
    let port = provider_answering(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\ncontent-length: 14\r\n\r\ndata: [DONE]\n\n",
    )
    .await;
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = events.clone();
    let emit: Emit = Arc::new(move |event| seen.lock().unwrap().push(event));
    let local = |port: u16| Provider {
        id: "local".into(),
        kind: Kind::OpenaiCompatible,
        model: "m".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
        key: None,
    };
    let models = Models::new(Ok(vec![local(port)]));
    // Ids out of JavaScript's safe integers, and zero, are refused.
    for id in [0, STREAM_ID_MAX + 1] {
        assert_eq!(
            models.send("local", openai(), id, emit.clone()).await.err(),
            Some(BODY_REFUSED)
        );
    }
    assert_eq!(
        models.send("local", openai(), 900, emit.clone()).await,
        Ok(900)
    );
    for _ in 0..200 {
        if events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["done"] == true)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .all(|event| event["stream"] == 900)
    );
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["done"] == true)
    );
    // A stream of the page that left emits nothing more.
    let silent = Models::new(Ok(vec![local(port)]));
    events.lock().unwrap().clear();
    silent
        .send("local", openai(), 901, emit.clone())
        .await
        .unwrap();
    silent.leave_page();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        events.lock().unwrap().is_empty(),
        "{:?}",
        events.lock().unwrap()
    );
}

#[tokio::test]
async fn p5_a3_an_id_in_use_is_refused_and_the_bound_counts_held_slots() {
    let models = Models::new(Ok(Vec::new()));
    models.streams.lock().await.insert(5, Slot::Reserved);
    let emit: Emit = Arc::new(|_| {});
    // An unknown provider is refused first; a known one meets the slot.
    let local = Models::new(Ok(vec![Provider {
        id: "local".into(),
        kind: Kind::OpenaiCompatible,
        model: "m".into(),
        endpoint: Some("http://127.0.0.1:9/v1".into()),
        key: None,
    }]));
    local.streams.lock().await.insert(5, Slot::Reserved);
    assert_eq!(
        local.send("local", openai(), 5, emit.clone()).await.err(),
        Some(STREAM_LIMIT)
    );
    for id in 100..(100 + STREAMS_MAX as u64) {
        local.streams.lock().await.insert(id, Slot::Reserved);
    }
    assert_eq!(
        local.send("local", openai(), 6, emit).await.err(),
        Some(STREAM_LIMIT)
    );
    assert!(models.streams.lock().await.contains_key(&5));
}

#[test]
fn p5_a3_an_empty_last_chunk_keeps_the_stream_intact() {
    // HTTP/2 commonly closes a stream with an empty DATA frame: `run` then takes "" before it finishes.
    let key = "sk-ant-api03-abcdefghijklmnop";
    let mut guard = ModelStreamGuard::new(Some(key));
    let mut out = String::new();
    for step in [
        guard.take("data: {\"text\":\"a long enough answer, well past the key\"}\n\n"),
        guard.take(""),
        guard.finish(""),
    ] {
        match step {
            StreamGuardStep::Emit(text) => out.push_str(&text),
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(
        out,
        "data: {\"text\":\"a long enough answer, well past the key\"}\n\n"
    );
}

#[tokio::test]
async fn p5_a3_run_refuses_a_quoted_or_split_key_with_model_stream_refused() {
    // Both a single-frame quoted key and a 1-char-per-delta split key abort fail-closed with zero leaked bytes.
    let key = "sk-ant-api03-abcdefghijklmnop";
    let quoted_body =
        "data: {\"type\":\"error\",\"message\":\"key sk-ant-api03-abcdefghijklmnop refused\"}\n\ndata: [DONE]\n\n"
            .to_owned();
    let split_body: String = key
        .chars()
        .map(|ch| {
            format!(
                "data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{}}}}}]}}\n\n",
                serde_json::to_string(&ch.to_string()).unwrap()
            )
        })
        .collect();

    for body in [quoted_body, split_body] {
        let response: &'static str = Box::leak(
            format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_boxed_str(),
        );
        let port = provider_answering(response).await;
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = events.clone();
        let emit: Emit = Arc::new(move |event| seen.lock().unwrap().push(event));
        let request =
            reqwest::Client::new().post(format!("http://127.0.0.1:{port}/v1/chat/completions"));
        run(3, request, &emit, Some(key), "").await;
        let events = events.lock().unwrap();
        let chunks: Vec<&str> = events
            .iter()
            .filter_map(|event| event["chunk"].as_str())
            .collect();
        let text = chunks.concat();
        assert!(text.is_empty(), "expected zero leaked prefix, got: {text}");
        let last = events.last().unwrap();
        assert_eq!(last["done"], true);
        assert_eq!(last["status"], 502);
        assert_eq!(last["code"], STREAM_REFUSED);
    }
}

#[test]
fn p5_a3_a_missing_key_file_is_a_missing_key() {
    let dir = crate::test_dir();
    let reference = KeyRef::File(FileRef {
        file: dir.path().join("absent.key"),
    });
    assert_eq!(resolve_key(&reference).err(), Some(KEY_MISSING));
}

#[cfg(unix)]
#[test]
fn p5_a3_a_key_file_reached_through_a_link_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let dir = crate::test_dir();
    let real = dir.path().join("real.key");
    std::fs::write(&real, "sk-a-file-key-0123").unwrap();
    std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
    let link = dir.path().join("link.key");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let reference = KeyRef::File(FileRef { file: link });
    assert_eq!(resolve_key(&reference).err(), Some(PERMISSIONS));
}

#[test]
fn an_event_is_one_inert_statement() {
    let payload = json!({
        "stream": 1,
        "chunk": "</script><b>&\u{2028}\u{2029}",
        "__proto__": { "polluted": true }
    });
    let script = event_script(&payload);
    assert!(
        script.starts_with(
            "window.dispatchEvent(new CustomEvent('loam:model',{detail:JSON.parse(\"{"
        )
    );
    assert!(!script.contains("{\"__proto__\""));
    for forbidden in ['<', '>', '&', '\u{2028}', '\u{2029}'] {
        assert!(!script.contains(forbidden), "{forbidden:?}");
    }
    let inner = script
        .strip_prefix("window.dispatchEvent(new CustomEvent('loam:model',{detail:JSON.parse(")
        .and_then(|rest| rest.strip_suffix(")}))"))
        .expect("the fixed JSON.parse statement");
    let text: String = serde_json::from_str(inner).unwrap();
    let parsed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(parsed, payload);
}

#[tokio::test]
async fn p5_s9_6_singleton_models_config_swap_preserves_active_cancelable_streams() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // Start a loopback HTTP server whose first stream stays open until cancelled, and whose
    // second connection completes immediately.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let (first_connected_tx, first_connected_rx) = tokio::sync::oneshot::channel::<()>();
    let (disconnected_tx, disconnected_rx) = tokio::sync::oneshot::channel::<()>();
    let (hold_tx, hold_rx) = tokio::sync::oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        // Connection 1: send headers + one chunk, then observe client disconnect when cancelled.
        let (mut s1, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let _ = s1.read(&mut buf).await;
        let _ = s1
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n12\r\ndata: {\"ok\":true}\n\r\n",
            )
            .await;
        let _ = s1.flush().await;
        let _ = first_connected_tx.send(());

        // Connection 2 (while connection 1 is still open): answer immediately for the new provider.
        let s2_task = tokio::spawn(async move {
            let (mut s2, _) = listener.accept().await.unwrap();
            let mut buf2 = vec![0u8; 4096];
            let _ = s2.read(&mut buf2).await;
            let body = "data: [DONE]\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let _ = s2.write_all(resp.as_bytes()).await;
        });

        // Wait until the client closes connection 1 (proving `cancel` actually aborted the task).
        let mut eof_buf = [0u8; 16];
        tokio::select! {
            res = s1.read(&mut eof_buf) => {
                if matches!(res, Ok(0) | Err(_)) {
                    let _ = disconnected_tx.send(());
                }
            }
            _ = hold_rx => {}
        }
        drop(s1);
        let _ = s2_task.await;
    });

    let provider_a = Provider {
        id: "local-a".into(),
        kind: Kind::OpenaiCompatible,
        model: "model-a".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
        key: None,
    };
    let provider_b = Provider {
        id: "local-b".into(),
        kind: Kind::OpenaiCompatible,
        model: "model-b".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
        key: None,
    };
    let models = Arc::new(Models::new(Ok(vec![provider_a])));

    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let seen = events.clone();
    let emit: Emit = Arc::new(move |event| seen.lock().unwrap().push(event));

    // Start active stream 1 on `local-a`.
    assert_eq!(
        models.send("local-a", openai(), 1, emit.clone()).await,
        Ok(1)
    );
    tokio::time::timeout(Duration::from_secs(5), first_connected_rx)
        .await
        .expect("first stream connects")
        .unwrap();
    assert!(models.streams.lock().await.contains_key(&1));

    // Hot-swap provider configuration on the singleton `Models`: remove `local-a`, add `local-b`.
    models.update_providers(Ok(vec![provider_b]));

    // Stream 1 is STILL active and tracked on the singleton after the config swap.
    assert!(models.streams.lock().await.contains_key(&1));

    // New requests see the updated config: `local-a` is gone, `local-b` works.
    assert_eq!(
        models
            .send("local-a", openai(), 2, emit.clone())
            .await
            .err(),
        Some(PROVIDER_UNKNOWN)
    );
    assert_eq!(models.send("local-b", openai(), 2, emit).await, Ok(2));

    // Wait for stream 2 to finish while stream 1 is still active.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if events
                .lock()
                .unwrap()
                .iter()
                .any(|ev| ev["stream"] == 2 && ev["done"] == true)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("stream 2 completes");
    assert!(models.streams.lock().await.contains_key(&1));

    // Cancelling stream 1 after the config swap aborts the underlying HTTP task (observed by
    // the server as a socket disconnect BEFORE releasing `hold_tx`) and removes the slot.
    models.cancel(1).await;
    assert!(!models.streams.lock().await.contains_key(&1));
    tokio::time::timeout(Duration::from_secs(5), disconnected_rx)
        .await
        .expect("server observes client disconnect on cancel")
        .unwrap();

    let _ = hold_tx.send(());
    server.await.unwrap();
}

/// #3576: what `on_page_load` runs when a page load starts (`page_load_started`, wired in `lib.rs`) silences the
/// leaving page's stream at once, before its cancel runs, and then cancels it: the slot is freed and the provider's
/// connection is closed.
#[tokio::test]
async fn p5_a3_a_page_load_start_silences_and_then_cancels_the_pages_streams() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let (late_tx, late_rx) = tokio::sync::oneshot::channel::<()>();
    let (late_sent_tx, late_sent_rx) = tokio::sync::oneshot::channel::<()>();
    let (closed_tx, closed_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buffer = vec![0u8; 65536];
        let _ = socket.read(&mut buffer).await;
        let _ = socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n12\r\ndata: {\"ok\":true}\n\r\n",
            )
            .await;
        let _ = socket.flush().await;
        // A chunk written after the page load started, while the stream is still open: it must reach no page.
        let _ = late_rx.await;
        let _ = socket.write_all(b"14\r\ndata: {\"late\":true}\n\r\n").await;
        let _ = socket.flush().await;
        let _ = late_sent_tx.send(());
        let mut rest = [0u8; 16];
        loop {
            match socket.read(&mut rest).await {
                Ok(0) | Err(_) => {
                    let _ = closed_tx.send(());
                    return;
                }
                Ok(_) => {}
            }
        }
    });

    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = events.clone();
    let emit: Emit = Arc::new(move |event| seen.lock().unwrap().push(event));
    let models = Arc::new(Models::new(Ok(vec![Provider {
        id: "local".into(),
        kind: Kind::OpenaiCompatible,
        model: "m".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
        key: None,
    }])));
    assert_eq!(models.send("local", openai(), 77, emit).await, Ok(77));
    // The first chunk, not only the status event: no event of the first chunk is still on its way.
    let chunked = || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.get("chunk").is_some())
    };
    for _ in 0..200 {
        if chunked() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(chunked(), "the stream answered before the page load");
    assert!(models.streams.lock().await.contains_key(&77));

    // The page load starts. Its cancel is not run yet, so only the silence protects the next page.
    let cancel = page_load_started(models.clone());
    events.lock().unwrap().clear();
    late_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), late_sent_rx)
        .await
        .expect("the provider wrote its late chunk")
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        events.lock().unwrap().is_empty(),
        "an event of the page that left: {:?}",
        events.lock().unwrap()
    );
    assert!(
        models.streams.lock().await.contains_key(&77),
        "nothing is cancelled until the future runs"
    );

    cancel.await;
    assert!(models.streams.lock().await.is_empty());
    tokio::time::timeout(Duration::from_secs(5), closed_rx)
        .await
        .expect("cancelling closed the provider's connection")
        .unwrap();
    assert!(events.lock().unwrap().is_empty());
}

#[test]
fn p5_a3_a_runs_joined_text_and_calls_match_the_shared_cross_language_fixture() {
    #[derive(Deserialize)]
    struct Expected {
        outcome: String,
        passed: Option<usize>,
    }
    #[derive(Deserialize)]
    struct Case {
        name: String,
        kind: Kind,
        key: Option<String>,
        body: Value,
        chunks: Vec<String>,
        expect: Expected,
    }
    #[derive(Deserialize)]
    struct Fixture {
        cases: Vec<Case>,
    }

    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../manifest/test/fixtures/model-run-cases.json");
    let raw = std::fs::read_to_string(&path).expect("read model-run-cases.json");
    let fixture: Fixture = serde_json::from_str(&raw).expect("parse model-run-cases.json");
    assert!(!fixture.cases.is_empty());

    let mut wrong = Vec::new();
    for case in fixture.cases {
        assert!(
            checked_body(case.kind, "m", case.body.clone()).is_ok(),
            "case {}: the body is one the relay sends",
            case.name
        );
        let mut guard =
            ModelStreamGuard::after(case.key.as_deref(), &earlier_reply(case.kind, &case.body));
        let mut emitted = String::new();
        let mut outcome = "ok";
        for step in 0..=case.chunks.len() {
            let answer = match case.chunks.get(step) {
                Some(chunk) => guard.take(chunk),
                None => guard.finish(""),
            };
            match answer {
                StreamGuardStep::Emit(text) => emitted.push_str(&text),
                StreamGuardStep::Refused => outcome = "refused",
                StreamGuardStep::Limit => outcome = "limit",
            }
            if outcome != "ok" {
                break;
            }
        }
        let passed = case.expect.passed.unwrap_or(case.chunks.len());
        if outcome != case.expect.outcome || emitted != case.chunks[..passed].concat() {
            wrong.push(format!("{}: {outcome}, emitted {emitted:?}", case.name));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn p5_a3_the_call_ids_a_stream_makes_the_guard_keep_have_a_cap() {
    let args = "x".repeat(40);
    let limited = |anthropic: bool, ids: &[&str]| {
        let mut guard = ModelStreamGuard::new(Some("sk-run-0123456789abcdef"));
        ids.iter().enumerate().any(|(index, id)| {
            let id = id.repeat(400_000);
            let events = if anthropic {
                [
                    json!({ "type": "content_block_start", "index": index,
                        "content_block": { "type": "tool_use", "id": id, "name": "note-list" } }),
                    json!({ "type": "content_block_delta", "index": index,
                        "delta": { "type": "input_json_delta", "partial_json": args } }),
                    json!({ "type": "content_block_stop", "index": index }),
                ]
            } else {
                let choice = |delta: Value, reason: Option<&str>| json!({ "choices": [{ "index": index, "delta": delta, "finish_reason": reason }] });
                [
                    choice(json!({ "tool_calls": [{ "index": index, "id": id, "function": { "name": "note-list" } }] }), None),
                    choice(json!({ "tool_calls": [{ "index": index, "function": { "arguments": args } }] }), None),
                    choice(json!({}), Some("tool_calls")),
                ]
            };
            // Each call's frames are let go before the next one's, so only its id is kept.
            events.iter().any(|event| {
                let name = event["type"].as_str().unwrap_or("message");
                guard.take(&format!("event: {name}\ndata: {event}\n\n")) == StreamGuardStep::Limit
            })
        })
    };
    for anthropic in [true, false] {
        assert!(!limited(anthropic, &["a", "b", "b", "a", "a"]));
        assert!(limited(anthropic, &["a", "b", "c"]));
    }
}

#[test]
fn p5_a3_no_call_counts_toward_the_tracked_state_cap_that_did_not_count_before() {
    let limited = |count: usize| {
        let mut guard = ModelStreamGuard::new(Some("sk-run-0123456789abcdef"));
        (0..count).any(|index| {
            let event = json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [
                { "index": index, "id": format!("c{index}"), "function": { "name": "note-list", "arguments": "{}" } }
            ] } }] });
            guard.take(&format!("data: {event}\n\n")) == StreamGuardStep::Limit
        })
    };
    assert!(!limited(84));
    assert!(limited(85));
}

#[cfg(unix)]
#[tokio::test]
async fn p5_a3_a_key_split_between_two_requests_of_a_run_ends_the_second() {
    use std::os::unix::fs::PermissionsExt;
    let key = "sk-run-0123456789abcdef";
    let dir = crate::test_dir();
    let file = dir.path().join("a.key");
    std::fs::write(&file, key).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    let answer = format!(
        "data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"{}\"}}}}]}}\n\ndata: [DONE]\n\n",
        &key[9..]
    );
    let response = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{answer}",
        answer.len()
    );
    let port = provider_answering(Box::leak(response.into_boxed_str())).await;
    let models = Models::new(Ok(vec![Provider {
        id: "local".into(),
        kind: Kind::OpenaiCompatible,
        model: "m".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}/v1")),
        key: Some(KeyRef::File(FileRef { file })),
    }]));
    // The same answer passes after no reply, and is refused after one that ends with the key's start.
    for (earlier, code) in [("Look", None), ("Look sk-run-01", Some(STREAM_REFUSED))] {
        let mut body = openai();
        body["messages"][2]["content"] = json!(earlier);
        let (sender, mut events) = tokio::sync::mpsc::unbounded_channel();
        let emit: Emit = Arc::new(move |event| sender.send(event).unwrap());
        models.send("local", body, 41, emit).await.unwrap();
        let mut text = String::new();
        let done = loop {
            let event = events.recv().await.unwrap();
            if let Some(chunk) = event["chunk"].as_str() {
                text.push_str(chunk);
            }
            if event["done"] == true {
                break event;
            }
        };
        assert_eq!(done["code"].as_str(), code, "after {earlier:?}");
        assert_eq!(text, if code.is_none() { answer.as_str() } else { "" });
        while !models.streams.lock().await.is_empty() {
            tokio::task::yield_now().await;
        }
    }
}
