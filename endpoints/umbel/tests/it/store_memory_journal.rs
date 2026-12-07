//! `store-check`'s `store.memory_journal` (D66) on both backends (#4548): a memory change older
//! than a minute whose trace id the journal does not hold is a warning. The comparison used to
//! run only after the embedded backend's `store.memory_rows` finding, so on PostgreSQL it never
//! ran and the report did not say so.
use std::path::Path;

use afd::{Actor, ActorKind, fixed_clock};
use serde_json::{Value, json};
use umbel::plugins::sdk;
use umbel::{Host, HostBuilder};

use crate::support;
use support::memory::{MemoryProbe, NOW, config as memory_config};
use support::{Scripted, call, cli_with};

fn ada() -> Actor {
    Actor::new(ActorKind::Human).with_id("ada")
}

fn memory_host(dir: &Path) -> Host {
    HostBuilder::open(dir)
        .unwrap()
        .with_compiled(sdk(MemoryProbe::new()))
        .with_clock(fixed_clock(NOW))
        .seal()
        .unwrap()
}

async fn store_cli(dir: &Path, words: &[&str], clock: i64) -> support::Run {
    cli_with(dir, words, Scripted::no_terminal(), |b| {
        b.with_compiled(sdk(MemoryProbe::new()))
            .with_clock(fixed_clock(clock))
    })
    .await
}

fn memory_journal(run: &support::Run) -> Value {
    let value = run.json();
    let checks = if value["success"] == true {
        &value["data"]["checks"]
    } else {
        &value["error"]["details"]["checks"]
    };
    checks
        .as_array()
        .unwrap_or_else(|| panic!("no checks: {value}"))
        .iter()
        .find(|check| check["id"] == "store.memory_journal")
        .unwrap_or_else(|| panic!("no store.memory_journal: {value}"))
        .clone()
}

/// Write two memories, then lose the journal: ten seconds on the changes are recent and pass,
/// ten minutes on both are named in a warning.
async fn the_check_compares_memory_with_the_journal(dir: &Path) {
    let host = memory_host(dir);
    for n in 1..=2 {
        let outcome = call(
            &host,
            ada(),
            "mem-remember",
            json!({ "space": "main", "args": { "n": n, "text": format!("memory text {n}") } }),
        )
        .await;
        assert!(outcome.success, "{outcome:?}");
    }
    drop(host);
    let healthy = store_cli(dir, &["store", "check", "space=main"], NOW + 600_000).await;
    let check = memory_journal(&healthy);
    assert_eq!(check["status"], "pass", "{}", healthy.stdout);

    // A crash between the memory write and its journal entry: the entries are gone.
    std::fs::remove_file(dir.join("state/journal.jsonl")).unwrap();
    let recent = store_cli(dir, &["store", "check", "space=main"], NOW + 10_000).await;
    assert_eq!(
        memory_journal(&recent)["status"],
        "pass",
        "{}",
        recent.stdout
    );
    let later = store_cli(dir, &["store", "check", "space=main"], NOW + 600_000).await;
    let check = memory_journal(&later);
    assert_eq!(check["status"], "warn", "{}", later.stdout);
    assert!(
        check["message"]
            .as_str()
            .unwrap()
            .starts_with("2 memory change(s) older than a minute have no journal entry"),
        "{check}"
    );
}

#[tokio::test]
async fn embedded_store_check_warns_of_memory_changes_the_journal_lost() {
    let dir = support::workspace(&memory_config("", ""));
    the_check_compares_memory_with_the_journal(dir.path()).await;
}

/// No memory yet: nothing to compare, so no line (and no warning for the missing journal).
async fn no_memory_journal_line_before_the_first_memory_write(dir: &Path) {
    let run = store_cli(dir, &["store", "check", "space=main"], NOW).await;
    let value = run.json();
    let checks = value["data"]["checks"]
        .as_array()
        .unwrap_or_else(|| panic!("no checks: {value}"));
    assert!(
        checks
            .iter()
            .all(|check| check["id"] != "store.memory_journal"),
        "{value}"
    );
}

#[tokio::test]
async fn embedded_store_check_has_no_memory_journal_line_before_the_first_memory_write() {
    let dir = support::workspace(&memory_config("", ""));
    no_memory_journal_line_before_the_first_memory_write(dir.path()).await;
}

#[cfg(all(feature = "store-postgres", feature = "cli"))]
#[test]
fn postgres_store_check_warns_of_memory_changes_the_journal_lost() {
    use crate::backends_pg::{
        PgTomlOptions, render_pg_toml, run_with_isolated_softhsm, seed_signed_certification,
        write_workspace,
    };
    use umbel_store::conformance::CertificationScope;
    use umbel_testkit_pg::PgCluster;

    run_with_isolated_softhsm(
        "store_memory_journal::postgres_store_check_warns_of_memory_changes_the_journal_lost",
        |hsm| {
            let content = PgCluster::start().expect("start content PG cluster");
            let keyring = PgCluster::start().expect("start keyring PG cluster");
            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: None,
                recovery_days: None,
                deployment_state: None,
                extra_toml: r#"[principal]
local_id = "ada"

[plugins]
enabled = ["mem"]

[plugins.mem]
source = "compiled:mem"
[plugins.mem.grants.memory_write]
allow = ["main"]
"#,
            });
            let ws = write_workspace(&toml);
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                let init = store_cli(ws.path(), &["store", "init"], NOW).await;
                assert_eq!(init.code, 0, "{}", init.stdout);
            });
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, NOW);
            rt.block_on(async {
                no_memory_journal_line_before_the_first_memory_write(ws.path()).await;
                the_check_compares_memory_with_the_journal(ws.path()).await;
            });
        },
    );
}

/// A memory store whose own check fails gets that failure's line, not a journal line repeating
/// it with a suggestion that does not help.
#[tokio::test]
async fn store_check_does_not_repeat_a_failed_memory_check_as_a_journal_warning() {
    let dir = support::workspace(&memory_config("", ""));
    let host = memory_host(dir.path());
    let outcome = call(
        &host,
        ada(),
        "mem-remember",
        json!({ "space": "main", "args": { "n": 1, "text": "memory text 1" } }),
    )
    .await;
    assert!(outcome.success, "{outcome:?}");
    drop(host);
    let store = dir.path().join("state/spaces/main/store");
    for name in ["memory.sqlite3", "memory.sqlite3-wal", "memory.sqlite3-shm"] {
        let _ = std::fs::remove_file(store.join(name));
    }
    let run = store_cli(dir.path(), &["store", "check", "space=main"], NOW + 600_000).await;
    let value = run.json();
    let checks = value["error"]["details"]["checks"]
        .as_array()
        .unwrap_or_else(|| panic!("a failed check: {value}"));
    assert!(
        checks.iter().any(
            |check| check["id"].as_str().unwrap().starts_with("store.memory")
                && check["status"] == "fail"
        ),
        "{value}"
    );
    assert!(
        checks
            .iter()
            .all(|check| check["id"] != "store.memory_journal"),
        "{value}"
    );
}

/// A memory store that opens but fails another check still gets the journal comparison: a broken
/// lexical lane does not hide changes the journal lost.
#[tokio::test]
async fn store_check_compares_the_journal_when_another_memory_check_fails() {
    let dir = support::workspace(&memory_config("", ""));
    let host = memory_host(dir.path());
    let outcome = call(
        &host,
        ada(),
        "mem-remember",
        json!({ "space": "main", "args": { "n": 1, "text": "memory text 1" } }),
    )
    .await;
    assert!(outcome.success, "{outcome:?}");
    drop(host);
    rusqlite::Connection::open(dir.path().join("state/spaces/main/store/memory.sqlite3"))
        .unwrap()
        .execute(
            "INSERT INTO records_fts (rowid, subject, tags, text) VALUES (999, 'x', 'x', 'x')",
            [],
        )
        .unwrap();
    std::fs::remove_file(dir.path().join("state/journal.jsonl")).unwrap();
    let run = store_cli(dir.path(), &["store", "check", "space=main"], NOW + 600_000).await;
    let value = run.json();
    let checks = value["error"]["details"]["checks"]
        .as_array()
        .unwrap_or_else(|| panic!("a failed check: {value}"));
    let status = |id: &str| {
        checks
            .iter()
            .find(|check| check["id"] == id)
            .map(|check| check["status"].clone())
    };
    assert_eq!(status("store.memory_index"), Some(json!("fail")), "{value}");
    assert_eq!(
        status("store.memory_journal"),
        Some(json!("warn")),
        "{value}"
    );
}
