//! Repeating an atomic batch under its idempotency key after a rollback
//! (`spec/atomic-batch.md`, A7 and A12; `spec/idempotency.md`, S6 and S10).

use std::sync::{
    atomic::{AtomicI64, AtomicUsize, Ordering},
    Arc,
};

use afd::{
    failure, success, success_with, BatchCommand, BatchOptions, BatchRequest, BatchResult,
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandParameter,
    CommandRegistry, CommandResult, IdempotencyOptions, IdempotencySupport, ResultOptions,
};
use async_trait::async_trait;
use serde_json::{json, Value};

/// Adds `sign * amount` to the balance. A credit names its debit as its undo.
struct Post {
    balance: Arc<AtomicI64>,
    sign: i64,
}

#[async_trait]
impl CommandHandler for Post {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        let amount = input["amount"].as_i64().unwrap();
        self.balance.fetch_add(self.sign * amount, Ordering::SeqCst);
        if self.sign < 0 {
            return success(json!({}));
        }
        success_with(
            json!({}),
            ResultOptions {
                undo_command: Some("account-debit".to_owned()),
                undo_args: Some([("amount".to_owned(), json!(amount))].into_iter().collect()),
                ..Default::default()
            },
        )
    }
}

/// Fails its first `failures` calls with a retryable error and applies nothing.
struct Notify {
    calls: AtomicUsize,
    failures: usize,
}

#[async_trait]
impl CommandHandler for Notify {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        if self.calls.fetch_add(1, Ordering::SeqCst) < self.failures {
            return failure(CommandError::new("BUSY", "Try again").with_retryable(true));
        }
        success(json!({}))
    }
}

/// A registry with the idempotency step, and the balance its commands change.
fn bank(notify_failures: usize) -> (CommandRegistry, Arc<AtomicI64>) {
    let balance = Arc::new(AtomicI64::new(0));
    let registry = CommandRegistry::new();
    registry.set_idempotency(IdempotencyOptions::new()).unwrap();
    let amount = || vec![CommandParameter::required_number("amount", "Amount")];
    let post = |sign| Post {
        balance: Arc::clone(&balance),
        sign,
    };
    let notify = Notify {
        calls: AtomicUsize::new(0),
        failures: notify_failures,
    };
    for definition in [
        CommandDefinition::new("account-credit", "Credit", amount(), post(1))
            .with_idempotency(IdempotencySupport::Keyed),
        // Declares nothing about repeats, so only the engine keeps it from running twice.
        CommandDefinition::new("account-debit", "Debit", amount(), post(-1)),
        CommandDefinition::new("notice-send", "Notify", vec![], notify)
            .with_idempotency(IdempotencySupport::Keyed),
    ] {
        registry.register(definition.with_mutation(true)).unwrap();
    }
    (registry, balance)
}

async fn credit_and_notify(registry: &CommandRegistry, key: &str) -> BatchResult<Value> {
    let request = BatchRequest::new(vec![
        BatchCommand::new("account-credit", json!({ "amount": 100 })),
        BatchCommand::new("notice-send", json!({})),
    ])
    .with_options(BatchOptions::new().with_atomic(true));
    let context = CommandContext::new().with_idempotency_key(key);
    registry.execute_batch_with_context(request, context).await
}

/// The first attempt every case starts from: rolled back in full.
async fn rolled_back(registry: &CommandRegistry, balance: &AtomicI64) {
    let first = credit_and_notify(registry, "order-1").await;
    assert!(!first.success);
    assert_eq!(first.summary.rolled_back, Some(1));
    assert_eq!(balance.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn control_a_new_key_after_rollback_applies_every_entry() {
    let (registry, balance) = bank(1);
    rolled_back(&registry, &balance).await;
    assert!(credit_and_notify(&registry, "order-2").await.success);
    assert_eq!(balance.load(Ordering::SeqCst), 100);
}

#[tokio::test]
async fn same_key_after_rollback_never_reports_a_missing_entry_as_applied() {
    let (registry, balance) = bank(1);
    rolled_back(&registry, &balance).await;
    let repeat = credit_and_notify(&registry, "order-1").await;
    // Applying the credit again and refusing the repeat are both sound.
    let expected = if repeat.success { 100 } else { 0 };
    assert_eq!(
        balance.load(Ordering::SeqCst),
        expected,
        "atomic batch reported success={} but its credit is not in the balance",
        repeat.success
    );
}

#[tokio::test]
async fn same_key_after_two_rollbacks_never_undoes_an_entry_twice() {
    let (registry, balance) = bank(2);
    rolled_back(&registry, &balance).await;
    let repeat = credit_and_notify(&registry, "order-1").await;
    assert!(!repeat.success);
    assert_eq!(
        balance.load(Ordering::SeqCst),
        0,
        "one credit was undone twice"
    );
}
