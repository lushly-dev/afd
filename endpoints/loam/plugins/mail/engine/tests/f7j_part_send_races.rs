//! Step F7j (the app's amendment, E2), its trust review: the races a part
//! send must not lose. An edit of a named reply, another send of an
//! overlapping list, and a settle of a send of unknown outcome each move the
//! set's revision or hold it, so a part send approved before is refused and
//! no reply goes that its preview did not show, or goes twice.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use afd::CommandMiddleware;
use loam_mail::engine::Engine;
use loam_mail::store::{Proposer, ReplyEdit, ReplySetChange, ReplySetSendRefusal, ReplySetState};
use serde_json::json;
use support::parts::{
    PART_PREVIEW, PART_SEND, approved, held, input, names_no_unsent, reply_state, revision,
    sent_to, show, with_token, world, written,
};
use support::settle::{SETTLE, names_its_attempt};
use support::smtp::SmtpFault;
use support::synced::Fixture;

/// Edits reply `reply` of set `id` straight in the store, as
/// `mail-replyset-update` would, from the set's revision now.
fn edit(engine: &Engine, id: i64, reply: i64) {
    engine
        .with_store(|store| {
            let at = store.replyset(id)?.unwrap().set.revision;
            let change = ReplySetChange {
                edit: Some(ReplyEdit {
                    reply,
                    text: "Edited after the approval.".to_string(),
                    text_digest: afd::input_digest(&json!("Edited after the approval."))
                        .unwrap_or_default(),
                }),
                ..ReplySetChange::default()
            };
            let person = Proposer {
                kind: "human".to_string(),
                id: None,
            };
            store.update_replyset(id, at, None, &change, &person, 1, |_| true)
        })
        .unwrap()
        .unwrap();
}

#[test]
fn an_edit_of_a_named_reply_after_its_approval_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let named = input(&set, set.revision, Some(&[set.bea]));
    let token = held(&fixture, &named);
    let edited = fixture.person(
        "mail-replyset-update",
        json!({ "replyset": set.id, "revision": set.revision, "reply": set.bea, "text": "Edited." }),
    );
    assert_eq!(edited["success"], true, "{edited}");
    let sent = with_token(&fixture, named, &token);
    assert_eq!(sent["error"]["code"], "PREVIEW_CHANGED", "{sent}");
    assert!(sent_to(&fixture).is_empty());
    assert_eq!(reply_state(&fixture, set.id, set.bea), "open");
}

#[test]
fn an_edit_between_the_check_and_the_send_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let named = input(&set, set.revision, Some(&[set.bea]));
    let token = held(&fixture, &named);
    // Innermost, so it runs after every check before the hold and the
    // approval's, right before the send's own transaction.
    let engine = Arc::clone(&fixture.engine);
    let (id, bea) = (set.id, set.bea);
    let hook: CommandMiddleware = Arc::new(move |name, _input, context, next| {
        let engine = Arc::clone(&engine);
        let sending = name == PART_SEND && context.approval.is_some();
        Box::pin(async move {
            if sending {
                edit(&engine, id, bea);
            }
            next(context).await
        })
    });
    fixture.registry.add_middleware(hook);
    let sent = with_token(&fixture, named, &token);
    assert_eq!(sent["error"]["code"], "PREVIEW_CHANGED", "{sent}");
    assert!(sent_to(&fixture).is_empty());
}

#[test]
fn an_overlapping_send_approved_at_the_same_revision_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let first = input(&set, set.revision, Some(&[set.ada, set.bea]));
    let second = input(&set, set.revision, Some(&[set.bea, set.cy]));
    let first_token = held(&fixture, &first);
    let second_token = held(&fixture, &second);

    let sent = with_token(&fixture, first, &first_token);
    assert_eq!(sent["success"], true, "{sent}");
    let again = with_token(&fixture, second.clone(), &second_token);
    assert_eq!(again["error"]["code"], "PREVIEW_CHANGED", "{again}");
    assert_eq!(sent_to(&fixture), ["ada@example.com", "bea@example.org"]);

    // Read again at the revision now, the overlap is named as sent.
    let now = revision(&fixture, set.id);
    let overlap = fixture.person(PART_SEND, input(&set, now, Some(&[set.bea, set.cy])));
    names_no_unsent(&overlap);
    assert_eq!(reply_state(&fixture, set.id, set.cy), "open");
}

#[test]
fn a_send_while_another_holds_the_set_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let cy = input(&set, set.revision, Some(&[set.cy]));
    let token = held(&fixture, &cy);
    // Another send of Ada's and Cy's replies has begun: the set is sending.
    let begun = fixture
        .engine
        .with_store(|store| {
            store.begin_replyset_part_send(set.id, set.revision, None, Some(&[set.ada, set.cy]))
        })
        .unwrap();
    assert!(begun.is_ok(), "{begun:?}");
    let refused = with_token(&fixture, cy.clone(), &token);
    assert_eq!(refused["error"]["code"], "WORK_RUNNING", "{refused}");
    let preview = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "replies": [set.cy] }),
    );
    assert_eq!(preview["error"]["code"], "WORK_RUNNING", "{preview}");
    assert!(sent_to(&fixture).is_empty());

    // That send ends having sent nothing: the set is open at the same
    // revision, and the send approved for Cy's reply alone goes.
    fixture
        .engine
        .with_store(|store| store.finish_replyset_send(set.id, ReplySetState::Open, false, 2))
        .unwrap();
    let sent = with_token(&fixture, cy, &token);
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent_to(&fixture), ["cy@example.net"]);
}

/// Settles `outbound` as `went` straight in the store.
fn settle(engine: &Engine, outbound: i64, went: bool) {
    let settled = engine
        .with_store(|store| store.settle_outbound(outbound, went, 1))
        .unwrap();
    assert!(settled.is_some());
}

/// A part send of Ada's reply whose outcome is unknown: its attempt.
fn ada_unknown(fixture: &Fixture, set: &support::parts::Set) -> i64 {
    fixture.smtp.world().fault = Some(SmtpFault::DropAfterHandover);
    let unknown = approved(fixture, input(set, set.revision, Some(&[set.ada])));
    fixture.smtp.world().fault = None;
    assert_eq!(
        unknown["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{unknown}"
    );
    unknown["error"]["details"]["outbound"].as_i64().unwrap()
}

#[test]
fn a_part_send_settled_as_not_gone_is_sent_again_only_when_named() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let outbound = ada_unknown(&fixture, &set);
    let unknown_at = revision(&fixture, set.id);
    // While its outcome is unknown, no part of the set is sent.
    let bea = fixture.person(PART_SEND, input(&set, unknown_at, Some(&[set.bea])));
    names_its_attempt(&bea, outbound);

    let settled = fixture.person(SETTLE, json!({ "outbound": outbound, "went": false }));
    assert_eq!(settled["success"], true, "{settled}");
    // An approval read before the settle is stale.
    let stale = fixture.person(PART_SEND, input(&set, unknown_at, Some(&[set.bea])));
    assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");

    // Ada's reply did not go, so it may be sent again, but only when named.
    let now = revision(&fixture, set.id);
    let sent = approved(&fixture, input(&set, now, Some(&[set.bea])));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["data"]["state"], "partial", "{sent}");
    assert_eq!(reply_state(&fixture, set.id, set.ada), "failed");
    let now = revision(&fixture, set.id);
    let rest = approved(&fixture, input(&set, now, Some(&[set.ada, set.cy])));
    assert_eq!(rest["data"]["state"], "sent", "{rest}");
    // Ada's mail was taken once before the drop, and once now.
    assert_eq!(
        sent_to(&fixture),
        [
            "ada@example.com",
            "bea@example.org",
            "ada@example.com",
            "cy@example.net"
        ]
    );
}

#[test]
fn a_part_send_settled_as_gone_never_sends_it_again() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let outbound = ada_unknown(&fixture, &set);
    settle(&fixture.engine, outbound, true);
    let now = revision(&fixture, set.id);
    let ada = fixture.person(PART_SEND, input(&set, now, Some(&[set.ada])));
    names_no_unsent(&ada);
    let rest = approved(&fixture, input(&set, now, Some(&[set.bea, set.cy])));
    assert_eq!(rest["data"]["state"], "sent", "{rest}");
    assert_eq!(
        sent_to(&fixture),
        ["ada@example.com", "bea@example.org", "cy@example.net"]
    );
}

#[test]
fn a_part_preview_refused_for_an_unknown_send_names_the_attempt_its_read_found() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let outbound = ada_unknown(&fixture, &set);
    // Settled the moment the refusal is made, before anything reads again.
    let engine = Arc::clone(&fixture.engine);
    let hook: CommandMiddleware = Arc::new(move |_name, _input, context, next| {
        let engine = Arc::clone(&engine);
        Box::pin(async move {
            let result = next(context).await;
            if result
                .error
                .as_ref()
                .is_some_and(|error| error.code == "SEND_OUTCOME_UNKNOWN")
            {
                settle(&engine, outbound, true);
            }
            result
        })
    });
    fixture.registry.add_middleware(hook);
    // The preview, which refuses in its handler, as Loam reads it before Send.
    let now = revision(&fixture, set.id);
    let refused = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "revision": now, "replies": [set.bea] }),
    );
    names_its_attempt(&refused, outbound);
    assert_eq!(reply_state(&fixture, set.id, set.ada), "sent");
    // The settle raised the revision, so a send at what the preview read is
    // stale, and the preview at it too.
    let stale = fixture.person(PART_SEND, input(&set, now, Some(&[set.bea])));
    assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");
    let preview = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "revision": now, "replies": [set.bea] }),
    );
    assert_eq!(preview["error"]["code"], "PREVIEW_CHANGED", "{preview}");
    assert_eq!(sent_to(&fixture), ["ada@example.com"]);
}

/// Review finding 13: two sends approved at the same revision for lists that
/// share a reply, the second while the first is handing its mail to SMTP.
/// The second is refused, and the reply both name goes once.
#[test]
fn an_overlapping_send_while_the_first_is_handing_over_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let first = input(&set, set.revision, Some(&[set.ada, set.bea]));
    let second = input(&set, set.revision, Some(&[set.bea, set.cy]));
    let first_token = held(&fixture, &first);
    let second_token = held(&fixture, &second);

    // Each message waits, once taken, for a permit before its `250`.
    let hold = Arc::new(tokio::sync::Semaphore::new(0));
    fixture.smtp.world().hold = Some(Arc::clone(&hold));
    std::thread::scope(|scope| {
        let sending = scope.spawn(|| with_token(&fixture, first, &first_token));
        // Wait until Ada's reply is taken and held mid-handover.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while fixture.smtp.received().is_empty() {
            assert!(
                std::time::Instant::now() < deadline,
                "the first send never reached SMTP"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let again = with_token(&fixture, second.clone(), &second_token);
        assert_eq!(again["error"]["code"], "WORK_RUNNING", "{again}");
        hold.add_permits(16);
        let sent = sending.join().unwrap();
        assert_eq!(sent["success"], true, "{sent}");
    });
    fixture.smtp.world().hold = None;

    assert_eq!(sent_to(&fixture), ["ada@example.com", "bea@example.org"]);
    // Asked again with its token, the second send's revision has moved on.
    let late = with_token(&fixture, second, &second_token);
    assert_eq!(late["error"]["code"], "PREVIEW_CHANGED", "{late}");
    assert_eq!(sent_to(&fixture), ["ada@example.com", "bea@example.org"]);
    assert_eq!(reply_state(&fixture, set.id, set.cy), "open");
}

/// Review finding 13, at the send's own transaction: an overlapping send that
/// begins after every check before it (the hold, the approval, the gate) is
/// refused by the transaction that marks the set sending, and sends nothing.
#[test]
fn an_overlapping_send_begun_after_every_check_is_refused_by_the_transaction() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let second = input(&set, set.revision, Some(&[set.bea, set.cy]));
    let token = held(&fixture, &second);
    // Innermost, so it runs after every middleware, right before the handler.
    let engine = Arc::clone(&fixture.engine);
    let (id, revision, ada, bea) = (set.id, set.revision, set.ada, set.bea);
    let hook: CommandMiddleware = Arc::new(move |name, _input, context, next| {
        let engine = Arc::clone(&engine);
        let sending = name == PART_SEND && context.approval.is_some();
        Box::pin(async move {
            if sending {
                let begun = engine
                    .with_store(|store| {
                        store.begin_replyset_part_send(id, revision, None, Some(&[ada, bea]))
                    })
                    .unwrap();
                assert!(begun.is_ok(), "{begun:?}");
            }
            next(context).await
        })
    });
    fixture.registry.add_middleware(hook);
    let refused = with_token(&fixture, second, &token);
    assert_eq!(refused["error"]["code"], "WORK_RUNNING", "{refused}");
    assert!(sent_to(&fixture).is_empty());
}

#[test]
fn the_send_transaction_refuses_another_set_under_the_id() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
    // Another set takes the id at the same revision, as a database file
    // replaced from outside can put there (#4453).
    let database = fixture.directory.path().join("data").join("mail.sqlite3");
    rusqlite::Connection::open(database)
        .unwrap()
        .execute(
            "UPDATE replyset SET created_at = created_at + 60000 WHERE id = ?1",
            [set.id],
        )
        .unwrap();
    // The check before the hold is passed by: the transaction that marks the
    // set sending is the guard.
    let begun = fixture
        .engine
        .with_store(|store| {
            store.begin_replyset_part_send(set.id, set.revision, Some(made), Some(&[set.ada]))
        })
        .unwrap();
    assert_eq!(
        begun.err(),
        Some(ReplySetSendRefusal::Replaced {
            created_at: made + 60000
        })
    );
    assert_eq!(show(&fixture, set.id)["state"], "open");
}
