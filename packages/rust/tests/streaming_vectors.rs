//! Specification-authored streaming profile vectors (`spec/streaming.md`, `spec/vectors/streaming.json`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use afd::cancellation::CancellationSignal;
use afd::commands::{CommandContext, CommandDefinition, CommandHandler, CommandRegistry};
use afd::errors::CommandError;
use afd::result::CommandResult;
use afd::stream_executor::{execute_stream, StreamExecutorOptions};
use afd::streaming::{
    collect_stream_data, consume_stream, create_complete_chunk, create_data_chunk,
    create_error_chunk, create_progress_chunk, StreamCallbacks, StreamChunk,
};
use async_trait::async_trait;
use futures_util::StreamExt;
use serde_json::{json, Value};

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors/streaming.json");
    let text = std::fs::read_to_string(&path).expect("read spec/vectors/streaming.json");
    serde_json::from_str(&text).expect("parse streaming.json")
}

struct VectorHandler {
    called: Arc<AtomicBool>,
    behavior: Value,
    delay_ms: Option<u64>,
    cancel_during: bool,
    signal: CancellationSignal,
}

#[async_trait]
impl CommandHandler for VectorHandler {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        self.called.store(true, Ordering::SeqCst);
        if let Some(delay) = self.delay_ms {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        if self.cancel_during {
            self.signal.cancel();
        }
        match self.behavior["kind"].as_str().unwrap() {
            "success" => afd::success(self.behavior["data"].clone()),
            "failure" => {
                let err_val = &self.behavior["error"];
                let mut err = CommandError::new(
                    err_val["code"].as_str().unwrap(),
                    err_val["message"].as_str().unwrap(),
                );
                if let Some(s) = err_val.get("suggestion").and_then(Value::as_str) {
                    err = err.with_suggestion(s);
                }
                if let Some(r) = err_val.get("retryable").and_then(Value::as_bool) {
                    err = err.with_retryable(r);
                }
                afd::result::failure(err)
            }
            "failure-no-error" => serde_json::from_value(json!({ "success": false })).unwrap(),
            other => panic!("unknown behavior kind: {other}"),
        }
    }
}

fn to_chunk(raw: &Value) -> StreamChunk<Value> {
    match raw["type"].as_str().unwrap() {
        "progress" => {
            let msg = raw.get("message").and_then(Value::as_str).unwrap_or("");
            StreamChunk::Progress(create_progress_chunk(
                raw["progress"].as_f64().unwrap(),
                msg,
            ))
        }
        "data" => StreamChunk::Data(create_data_chunk(
            raw["data"].clone(),
            raw["index"].as_u64().unwrap() as usize,
            raw["isLast"].as_bool().unwrap(),
        )),
        "complete" => StreamChunk::Complete(create_complete_chunk(
            raw["totalChunks"].as_u64().unwrap() as usize,
            raw["totalDurationMs"].as_u64().unwrap() as f64,
        )),
        "error" => {
            let err_val = &raw["error"];
            let mut err = CommandError::new(
                err_val["code"].as_str().unwrap(),
                err_val["message"].as_str().unwrap(),
            );
            if let Some(s) = err_val.get("suggestion").and_then(Value::as_str) {
                err = err.with_suggestion(s);
            }
            if let Some(r) = err_val.get("retryable").and_then(Value::as_bool) {
                err = err.with_retryable(r);
            }
            StreamChunk::Error(create_error_chunk(
                err,
                raw["chunksBeforeError"].as_u64().unwrap() as usize,
                raw["recoverable"].as_bool().unwrap(),
            ))
        }
        other => panic!("unknown chunk type: {other}"),
    }
}

#[tokio::test]
async fn streaming_executor_vectors() {
    let data = vectors();
    for case in data["executor"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let signal = CancellationSignal::new();
        if case
            .get("preCancelled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            signal.cancel();
        }
        let called = Arc::new(AtomicBool::new(false));
        let registry = CommandRegistry::new();
        registry
            .register(CommandDefinition::new(
                "item-stream",
                "Stream vector command",
                vec![],
                VectorHandler {
                    called: Arc::clone(&called),
                    behavior: case["behavior"].clone(),
                    delay_ms: case.get("delayMs").and_then(Value::as_u64),
                    cancel_during: case
                        .get("cancelDuringExecution")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    signal: signal.clone(),
                },
            ))
            .expect("register command");

        let mut options = StreamExecutorOptions::new();
        let has_timeout = case.get("timeoutMs").and_then(Value::as_u64).is_some();
        if let Some(ms) = case.get("timeoutMs").and_then(Value::as_u64) {
            options = options.with_timeout_ms(ms);
        }

        let context = CommandContext::new().with_cancellation(signal);
        let chunks: Vec<_> =
            execute_stream(&registry, "item-stream", json!({}), Some(context), options)
                .collect()
                .await;

        if has_timeout && !cfg!(feature = "native") {
            assert!(
                !called.load(Ordering::SeqCst),
                "case {id}: without native feature, timeout fails closed before handler"
            );
            assert_eq!(
                chunks.len(),
                1,
                "case {id}: single UNSUPPORTED_OPTION chunk"
            );
            match &chunks[0] {
                StreamChunk::Error(e) => {
                    assert_eq!(e.error.code, "UNSUPPORTED_OPTION", "case {id}");
                }
                other => panic!("case {id}: expected error chunk, got {other:?}"),
            }
            continue;
        }

        let expected = &case["expect"];
        assert_eq!(
            called.load(Ordering::SeqCst),
            expected["commandCalled"].as_bool().unwrap(),
            "case {id}: commandCalled"
        );
        let exp_chunks = expected["chunks"].as_array().unwrap();
        assert_eq!(chunks.len(), exp_chunks.len(), "case {id}: chunk count");

        for (actual, exp) in chunks.iter().zip(exp_chunks.iter()) {
            let wire = serde_json::to_value(actual).expect("serialize chunk");
            assert_eq!(wire["type"], exp["type"], "case {id}: chunk type");
            match actual {
                StreamChunk::Data(d) => {
                    assert_eq!(d.data, exp["data"], "case {id}: data");
                    assert_eq!(
                        d.index,
                        exp["index"].as_u64().unwrap() as usize,
                        "case {id}: index"
                    );
                    assert_eq!(
                        d.is_last,
                        exp["isLast"].as_bool().unwrap(),
                        "case {id}: isLast"
                    );
                }
                StreamChunk::Complete(c) => {
                    assert_eq!(
                        c.total_chunks,
                        exp["totalChunks"].as_u64().unwrap() as usize,
                        "case {id}: totalChunks"
                    );
                }
                StreamChunk::Error(e) => {
                    assert_eq!(
                        e.error.code,
                        exp["errorCode"].as_str().unwrap(),
                        "case {id}: code"
                    );
                    assert_eq!(
                        e.chunks_before_error,
                        exp["chunksBeforeError"].as_u64().unwrap() as usize,
                        "case {id}: chunksBeforeError"
                    );
                    assert_eq!(
                        e.recoverable,
                        exp["recoverable"].as_bool().unwrap(),
                        "case {id}: recoverable"
                    );
                    if let Some(retryable) = exp.get("retryable").and_then(Value::as_bool) {
                        assert_eq!(e.error.retryable, Some(retryable), "case {id}: retryable");
                    }
                    if let Some(exp_rec) = exp.get("recovery") {
                        let actual_rec = wire["error"]
                            .get("recovery")
                            .cloned()
                            .unwrap_or(Value::Null);
                        assert_eq!(&actual_rec, exp_rec, "case {id}: recovery");
                    }
                    if let Some(has_resume) = exp.get("hasResumeFrom").and_then(Value::as_bool) {
                        assert_eq!(
                            e.resume_from.is_some(),
                            has_resume,
                            "case {id}: hasResumeFrom"
                        );
                    }
                }
                StreamChunk::Progress(_) => panic!("unexpected progress chunk in {id}"),
                _ => panic!("unexpected stream chunk variant in {id}"),
            }
        }
    }
}

#[tokio::test]
async fn streaming_consumer_vectors() {
    let data = vectors();
    for case in data["consumer"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let chunks: Vec<_> = case["chunks"]
            .as_array()
            .unwrap()
            .iter()
            .map(to_chunk)
            .collect();
        let data_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let progress_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let dc = Arc::clone(&data_count);
        let pc = Arc::clone(&progress_count);
        let callbacks = StreamCallbacks {
            on_data: Some(Box::new(move |_| {
                dc.fetch_add(1, Ordering::SeqCst);
            })),
            on_progress: Some(Box::new(move |_| {
                pc.fetch_add(1, Ordering::SeqCst);
            })),
            on_complete: None,
            on_error: None,
        };

        let outcome = consume_stream(chunks.clone(), &callbacks).await;
        let exp = &case["expectConsume"];
        assert_eq!(
            data_count.load(Ordering::SeqCst),
            exp["dataCount"].as_u64().unwrap() as usize,
            "case {id}: dataCount"
        );
        assert_eq!(
            progress_count.load(Ordering::SeqCst),
            exp["progressCount"].as_u64().unwrap() as usize,
            "case {id}: progressCount"
        );

        match exp["type"].as_str().unwrap() {
            "complete" => {
                let complete = outcome.expect("expected complete");
                assert_eq!(
                    complete.total_chunks,
                    exp["totalChunks"].as_u64().unwrap() as usize,
                    "case {id}: totalChunks"
                );
            }
            "error" => {
                let err_chunk = outcome.expect_err("expected error");
                let wire = serde_json::to_value(&err_chunk).expect("serialize error chunk");
                assert_eq!(
                    err_chunk.error.code,
                    exp["errorCode"].as_str().unwrap(),
                    "case {id}: errorCode"
                );
                assert_eq!(
                    err_chunk.chunks_before_error,
                    exp["chunksBeforeError"].as_u64().unwrap() as usize,
                    "case {id}: chunksBeforeError"
                );
                assert_eq!(
                    err_chunk.recoverable,
                    exp["recoverable"].as_bool().unwrap(),
                    "case {id}: recoverable"
                );
                if let Some(retryable) = exp.get("retryable").and_then(Value::as_bool) {
                    assert_eq!(
                        err_chunk.error.retryable,
                        Some(retryable),
                        "case {id}: retryable"
                    );
                }
                if let Some(exp_rec) = exp.get("recovery") {
                    let actual_rec = wire["error"]
                        .get("recovery")
                        .cloned()
                        .unwrap_or(Value::Null);
                    assert_eq!(&actual_rec, exp_rec, "case {id}: recovery");
                }
            }
            other => panic!("unexpected type: {other}"),
        }

        if let Some(exp_collect) = case.get("expectCollect").and_then(Value::as_array) {
            let collected = collect_stream_data(&chunks);
            assert_eq!(&collected, exp_collect, "case {id}: collectStreamData");
        }
    }
}
