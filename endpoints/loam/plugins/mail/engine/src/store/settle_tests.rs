//! The plans of settling's lookups by attempt (step F7h's follow-up,
//! #4135): `mail-status` looks up the reply of each reply set's attempt of
//! unknown outcome it shows, and settling one finds its reply, so neither
//! may scan every reply.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::settle;
use super::test_mail::Mail;
use super::{Home, Store, schema};

#[test]
fn every_lookup_by_attempt_uses_the_outbound_index() {
    let mail = Mail::new();
    let mut failed = Vec::new();
    for (name, sql) in settle::every_query() {
        let mut statement = mail
            .store
            .connection
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap();
        let bound = statement.parameter_count();
        let plan: Vec<String> = statement
            .query_map(rusqlite::params_from_iter(vec![1_i64; bound]), |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let plan = plan.join("\n");
        if plan.lines().any(|line| line.starts_with("SCAN"))
            || !plan.contains("replyset_reply_outbound (outbound_id=?)")
        {
            failed.push(format!("{name}:\n{plan}"));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n\n"));
}

#[test]
fn a_store_from_before_the_index_keeps_its_replies_and_finds_them() {
    let directory = tempfile::tempdir().unwrap();
    let home = Home::at(directory.path().join("data"));
    {
        // Version 26 wrote these: a reply set of two replies, one sent by
        // attempt 1 and one never sent.
        let store = Store::open_with(&home, &schema::MIGRATIONS[..26]).unwrap();
        store
            .connection
            .execute_batch(
                "INSERT INTO account (id, provider, address, created_at)
                     VALUES (1, 'icloud', 'person@example.com', 0);
                 INSERT INTO outbound (id, account_id, kind, message_id, recipients, state,
                                       sender_kind, started_at)
                     VALUES (1, 1, 'replyset', '<a@example.com>', 1, 'unknown', 'person', 0);
                 INSERT INTO replyset (id, account_id, revision, state, creator_kind,
                                       created_at, updated_at)
                     VALUES (1, 1, 1, 'unknown', 'person', 0, 0);
                 INSERT INTO replyset_reply (id, replyset_id, ordinal, recipient_address,
                                             subject, updated_at, send_state, outbound_id)
                     VALUES (1, 1, 0, 'ada@example.com', 'Re: one', 0, 'unknown', 1),
                            (2, 1, 1, 'bea@example.org', 'Re: two', 0, 'none', NULL);",
            )
            .unwrap();
    }
    let store = Store::open(&home).unwrap();
    assert_eq!(
        store.schema_version().unwrap(),
        u32::try_from(schema::MIGRATIONS.len()).unwrap()
    );
    assert_eq!(store.reply_of_attempt(1).unwrap(), Some((1, 1)));
    assert_eq!(store.reply_of_attempt(2).unwrap(), None);
    let replies: i64 = store
        .connection
        .query_row("SELECT count(*) FROM replyset_reply", [], |row| row.get(0))
        .unwrap();
    assert_eq!(replies, 2);
}
