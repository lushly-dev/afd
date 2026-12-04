//! Step F7h (the app's amendment, E7), from its review: the command line
//! with no terminal on standard input is refused `FORBIDDEN` before it opens
//! the store. Opening the store marks an interrupted send `unknown`, so a
//! refused settle must not open it: a send left `sending` stays so, and a
//! data directory that did not exist is not made.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::process::{Command, Stdio};

use loam_mail::home::Home;
use loam_mail::store::{Proposer, Store};
use serde_json::Value;

fn settle(data: &std::path::Path) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_loam-mail"))
        .args(["mail-outbound-settle", r#"{"outbound":1,"went":true}"#])
        .env("LOAM_MAIL_HOME", data)
        .stdin(Stdio::null())
        .output()
        .expect("the program runs")
}

#[test]
fn a_settle_without_a_terminal_is_refused_before_the_store_opens() {
    let directory = tempfile::tempdir().unwrap();

    // No data directory: none is made.
    let fresh = directory.path().join("fresh");
    let refused = settle(&fresh);
    assert_eq!(refused.status.code(), Some(1), "{refused:?}");
    let result: Value = serde_json::from_slice(&refused.stdout).unwrap();
    assert_eq!(result["error"]["code"], "FORBIDDEN", "{result}");
    assert_eq!(
        result["error"]["suggestion"],
        "Only the person settles a send of unknown outcome."
    );
    assert!(!fresh.exists(), "the data directory was made");

    // A store whose send was left `sending` by a process that stopped.
    let data = directory.path().join("data");
    {
        let mut store = Store::open(&Home::at(data.clone())).unwrap();
        let account = store
            .add_account("icloud", "person@example.com", 0)
            .unwrap();
        let person = Proposer {
            kind: "human".to_string(),
            id: None,
        };
        store
            .begin_unsubscribe(account, "unsubscribe-https-1", &person, 0)
            .unwrap();
    }
    let refused = settle(&data);
    assert_eq!(refused.status.code(), Some(1), "{refused:?}");
    let result: Value = serde_json::from_slice(&refused.stdout).unwrap();
    assert_eq!(result["error"]["code"], "FORBIDDEN", "{result}");

    let connection = rusqlite::Connection::open_with_flags(
        data.join("mail.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    let state: String = connection
        .query_row("SELECT state FROM outbound WHERE id = 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(state, "sending", "the store was opened and recovered");
    assert!(
        !data.join("journal.jsonl").exists(),
        "the journal was written"
    );
}
