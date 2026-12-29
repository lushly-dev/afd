//! `CommandRegistry::execute` per-call cost, with 0 and 4 pass-through middleware and with an
//! output budget (#1764). Run with `cargo bench --bench execute`.
//!
//! It prints heap allocations and bytes allocated per call, counted by a global allocator, which
//! do not vary with machine load, and the median time per call over several rounds, which does.
//! No benchmark framework: it needs only the crate and Tokio.

#![allow(unsafe_code)]

use afd::{
    success, CommandContext, CommandDefinition, CommandHandler, CommandMiddleware, CommandRegistry,
    CommandResult, DirectClient,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

const CALLS: u32 = 2_000;
const ROUNDS: usize = 5;

/// The system allocator, counting allocations and bytes.
struct Counting;

static ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        BYTES.fetch_add(layout.size() as u64, Ordering::Relaxed);
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout);
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        BYTES.fetch_add(new_size as u64, Ordering::Relaxed);
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

struct Echo;

#[async_trait]
impl CommandHandler for Echo {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(input)
    }
}

/// A realistic input: 50 records of a few fields each.
fn input() -> Value {
    let items: Vec<Value> = (0..50)
        .map(|index| {
            json!({
                "id": format!("item-{index}"),
                "title": "A todo with a moderately long title",
                "done": index % 2 == 0,
                "priority": index % 5,
                "tags": ["work", "home"],
            })
        })
        .collect();
    json!({ "items": items })
}

fn pass_through() -> CommandMiddleware {
    Arc::new(|_name, _input, context, next| Box::pin(async move { next(context).await }))
}

fn registry(layers: usize, budget: bool) -> CommandRegistry {
    let registry = CommandRegistry::new();
    let mut command = CommandDefinition::new("bench-echo", "Echo the input", vec![], Echo);
    if budget {
        command = command.with_output_budget(1 << 20, 1 << 22);
    }
    let schema = json!({"type": "object", "properties": {"items": {"type": "array"}}});
    registry
        .register_with_schema(command, schema)
        .expect("registers");
    for _ in 0..layers {
        registry.add_middleware(pass_through());
    }
    registry
}

async fn call(registry: &CommandRegistry, input: &Value) {
    let result = registry.execute("bench-echo", input.clone(), None).await;
    assert!(result.data.is_some_and(|data| data["items"].is_array()));
}

async fn measure(label: &str, registry: &CommandRegistry, input: &Value) {
    benchmark(label, input, CALLS, async || call(registry, input).await).await;
}

async fn benchmark(label: &str, input: &Value, calls: u32, run: impl AsyncFn()) {
    // The caller's own copy of the input is counted apart and subtracted.
    let (copies, copy_bytes) = counted(|| drop(std::hint::black_box(input.clone())));
    run().await;
    let before = (
        ALLOCATIONS.load(Ordering::Relaxed),
        BYTES.load(Ordering::Relaxed),
    );
    run().await;
    let allocations = ALLOCATIONS.load(Ordering::Relaxed) - before.0 - copies;
    let bytes = BYTES.load(Ordering::Relaxed) - before.1 - copy_bytes;

    let mut rounds = Vec::with_capacity(ROUNDS);
    for _ in 0..ROUNDS {
        let start = Instant::now();
        for _ in 0..calls {
            run().await;
        }
        rounds.push(start.elapsed().as_nanos() / u128::from(calls));
    }
    rounds.sort_unstable();
    println!(
        "{label:<28} {allocations:>6} allocations {bytes:>8} bytes {:>8} ns/call",
        rounds[ROUNDS / 2]
    );
}

fn counted(run: impl FnOnce()) -> (u64, u64) {
    let before = (
        ALLOCATIONS.load(Ordering::Relaxed),
        BYTES.load(Ordering::Relaxed),
    );
    run();
    (
        ALLOCATIONS.load(Ordering::Relaxed) - before.0,
        BYTES.load(Ordering::Relaxed) - before.1,
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    #[cfg(feature = "server-auth")]
    direct_tools().await;
    let input = input();
    measure("0 middleware", &registry(0, false), &input).await;
    measure("4 middleware", &registry(4, false), &input).await;
    measure("0 middleware, output budget", &registry(0, true), &input).await;
    measure("4 middleware, output budget", &registry(4, true), &input).await;

    let plain = registry(0, false);
    let small = json!({"items": []});
    benchmark("empty array", &small, 100_000, async || {
        call(&plain, &small).await
    })
    .await;
    let client = DirectClient::new(Arc::new(plain));
    benchmark("direct, no approval hook", &input, CALLS, async || {
        let result = client.call("bench-echo", input.clone(), None).await;
        assert!(result.data.is_some_and(|data| data["items"].is_array()));
    })
    .await;

    let nested = CommandRegistry::new();
    nested
        .register_with_schema(
            CommandDefinition::new("bench-echo", "Echo the input", vec![], Echo),
            json!({"type":"object","properties":{"items":{"type":"array","items":{
                "type":"object","properties":{"a":{},"b":{},"c":{},"d":{},"e":{},"f":{}}
            }}}}),
        )
        .unwrap();
    let row = json!({"a":1,"b":2,"c":3,"d":4,"e":5,"f":6});
    let rows = json!({"items": vec![row; 500]});
    benchmark("500 six-field objects", &rows, 100, async || {
        call(&nested, &rows).await
    })
    .await;
}

#[cfg(feature = "server-auth")]
#[path = "../tests/common/mod.rs"]
mod common;

/// Run with --features server-auth. Reuse the service and a synthetic signed token across calls.
#[cfg(feature = "server-auth")]
async fn direct_tools() {
    use afd::server::auth::{Credentials, ScopeDecision, ScopeResolver};
    use afd::server::{HttpOptions, McpServer};
    use common::auth::{authorization, post, send_to, token_with_scope};

    struct Reader;
    impl ScopeResolver for Reader {
        fn resolve(&self, _: &str, _: &Value, _: &Credentials) -> ScopeDecision {
            ScopeDecision::Allowed
        }
        fn visible(&self, _: &str, _: &Credentials) -> bool {
            true
        }
    }

    let token = token_with_scope(Some("todo:read"));
    for size in [10, 200] {
        let registry = Arc::new(CommandRegistry::new());
        for i in 0..size {
            let mut command =
                CommandDefinition::new(format!("bench-read{i}"), "Read", vec![], Echo);
            command.expose.mcp = true;
            registry.register(command).unwrap();
        }
        let server = McpServer::new(registry, "bench", "1");
        let params = json!({"name":format!("bench-read{}", size - 1),"arguments":{}});
        let plain = server.streamable_http_service(HttpOptions::default());
        let signed = server
            .with_authorization(
                authorization()
                    .with_resolver(Reader)
                    .with_filter_tools_by_scope(true),
            )
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        for auth in [false, true] {
            let label = format!("tools/call {size}, auth {auth}");
            benchmark(&label, &params, 500, async || {
                let request = post("tools/call", params.clone(), auth.then_some(token.as_str()));
                let answer = if auth {
                    send_to(signed.clone(), request).await
                } else {
                    send_to(plain.clone(), request).await
                };
                assert_eq!(
                    common::command_result(&answer.body)["success"],
                    true,
                    "{}",
                    answer.body
                );
            })
            .await;
        }
    }
}
