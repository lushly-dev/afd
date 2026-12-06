//! Step F7j (the app's amendment, E2): `mail-replyset-preview` and
//! `mail-replyset-send` are as before, so the copilot's and the terminal's
//! sends are unchanged: the preview, its digest and the summary the approval is held
//! with, and the send's result. The preview's bytes and the summary are
//! pinned as main gave them before F7j (review finding 15), for an open set
//! and for a set left partial by a refusal.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::canonical_json;
use serde_json::{Value, json};
use support::parts::{
    PART_PREVIEW, PREVIEW, TEXTS, approved, input, revision, sent_to, summary, world, written,
};
use support::smtp::SmtpFault;
use support::synced::Fixture;

/// `data`, with the `reply` `mail-replyset-part-preview` adds to each row
/// taken out.
fn without_ids(data: &Value) -> Value {
    let mut data = data.clone();
    for row in data["replyset"]["replies"].as_array_mut().unwrap() {
        assert!(row["reply"].is_i64(), "{row}");
        row.as_object_mut().unwrap().remove("reply");
    }
    data
}

#[test]
fn the_preview_without_replies_is_the_whole_unsent_set() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let whole = fixture.person(PREVIEW, json!({ "replyset": set.id }));
    let named = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "replies": [set.ada, set.bea, set.cy] }),
    );
    assert_eq!(whole["success"], true, "{whole}");
    assert_eq!(
        canonical_json(&whole["data"]).unwrap(),
        canonical_json(&without_ids(&named["data"])).unwrap()
    );
    assert_eq!(
        whole["data"]["replyset"]["replies"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    // And once part is sent, the rest, as before.
    approved(&fixture, input(&set, set.revision, Some(&[set.bea])));
    let rest = fixture.person(PREVIEW, json!({ "replyset": set.id }));
    let named = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "replies": [set.ada, set.cy] }),
    );
    assert_eq!(
        canonical_json(&rest["data"]).unwrap(),
        canonical_json(&without_ids(&named["data"])).unwrap()
    );
    assert_eq!(
        rest["data"]["replyset"]["content"]["alreadySent"],
        json!(["bea@example.org"])
    );
}

#[test]
fn the_summary_without_replies_is_unchanged() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let account = fixture.account.id.0;
    assert_eq!(
        summary(&fixture, &input(&set, set.revision, None)),
        format!(
            "Send reply set {} from account {account}: 3 replies",
            set.id
        )
    );
    assert_eq!(
        summary(&fixture, &input(&set, set.revision, Some(&[set.cy]))),
        format!(
            "Send reply set {} from account {account}: 1 of its 3 unsent replies",
            set.id
        )
    );
    approved(&fixture, input(&set, set.revision, Some(&[set.cy])));
    let now = revision(&fixture, set.id);
    assert_eq!(
        summary(&fixture, &input(&set, now, None)),
        format!(
            "Send reply set {} from account {account}: 2 remaining replies",
            set.id
        )
    );
}

#[test]
fn the_send_without_replies_sends_every_reply_and_says_so_as_before() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let sent = approved(&fixture, input(&set, set.revision, None));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(
        sent_to(&fixture),
        ["ada@example.com", "bea@example.org", "cy@example.net"]
    );
    let data = &sent["data"];
    let mut keys: Vec<&str> = data
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "account",
            "recordSaved",
            "replies",
            "replyset",
            "revision",
            "sent",
            "sentCopies",
            "state",
            "total",
        ]
    );
    assert_eq!(data["state"], "sent", "{sent}");
    assert_eq!(data["sent"], 3, "{sent}");
    assert_eq!(data["total"], 3, "{sent}");
    assert_eq!(data["revision"], set.revision + 1, "{sent}");
    let order: Vec<i64> = data["replies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["reply"].as_i64().unwrap())
        .collect();
    assert_eq!(order, [set.ada, set.bea, set.cy]);
}

/// The canonical preview of an open set of three whose shared text is Bea's
/// reply, as main gave it before F7j.
const OPEN_PREVIEW: &str = r#"{"replyset":{"content":{"alreadySent":[],"sharedText":"Words for Bea.","trust":"content"},"from":"person@example.com","id":1,"replies":[{"author":"human","authorName":null,"content":{"subject":"Re: About ada0","text":"Words for Ada.","to":"ada@example.com","toName":"Ada","trust":"content"},"differs":true,"replyToDiffers":false},{"author":"human","authorName":null,"content":{"subject":"Re: About bea0","text":"Words for Bea.","to":"bea@example.org","toName":"Bea","trust":"content"},"differs":false,"replyToDiffers":false},{"author":"human","authorName":null,"content":{"subject":"Re: About cy0","text":"Words for Cy.","to":"cy@example.net","toName":"Cy","trust":"content"},"differs":true,"replyToDiffers":false}],"revision":4,"state":"open"}}"#;

/// The same set's canonical preview once Ada's reply went and the provider
/// refused Bea's, leaving it partial, as main gave it before F7j.
const PARTIAL_PREVIEW: &str = r#"{"replyset":{"content":{"alreadySent":["ada@example.com"],"sharedText":"Words for Bea.","trust":"content"},"from":"person@example.com","id":1,"replies":[{"author":"human","authorName":null,"content":{"subject":"Re: About bea0","text":"Words for Bea.","to":"bea@example.org","toName":"Bea","trust":"content"},"differs":false,"replyToDiffers":false},{"author":"human","authorName":null,"content":{"subject":"Re: About cy0","text":"Words for Cy.","to":"cy@example.net","toName":"Cy","trust":"content"},"differs":true,"replyToDiffers":false}],"revision":5,"state":"partial"}}"#;

#[test]
fn the_preview_and_summary_without_replies_are_mains_bytes() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, TEXTS[1]);
    assert_eq!((set.id, set.revision, fixture.account.id.0), (1, 4, 1));
    let open = fixture.person(
        PREVIEW,
        json!({ "replyset": set.id, "revision": set.revision }),
    );
    assert_eq!(canonical_json(&open["data"]).unwrap(), OPEN_PREVIEW);
    assert_eq!(
        summary(&fixture, &input(&set, set.revision, None)),
        "Send reply set 1 from account 1: 3 replies"
    );

    fixture.smtp.world().faults =
        std::collections::VecDeque::from([None, Some(SmtpFault::RefuseMailFrom(550))]);
    let refused = approved(&fixture, input(&set, set.revision, None));
    fixture.smtp.world().faults.clear();
    assert_eq!(refused["error"]["code"], "PROVIDER_REFUSED", "{refused}");
    assert_eq!(refused["error"]["details"]["state"], "partial", "{refused}");
    let now = revision(&fixture, set.id);
    assert_eq!(now, 5);
    let partial = fixture.person(PREVIEW, json!({ "replyset": set.id, "revision": now }));
    assert_eq!(canonical_json(&partial["data"]).unwrap(), PARTIAL_PREVIEW);
    assert_eq!(
        summary(&fixture, &input(&set, now, None)),
        "Send reply set 1 from account 1: 2 remaining replies"
    );
}

/// A whole-set preview too large for the caller's budget is main's
/// `PREVIEW_TOO_LARGE`, byte for byte: no `details`, which only a part
/// preview's carries.
#[test]
fn an_oversized_whole_preview_is_mains_error() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let context = afd::CommandContext::new()
        .with_interface(afd::CommandInterface::Cli)
        .with_actor(afd::ActorKind::Human)
        .with_output_budget_ask(16);
    let refused = fixture.execute(PREVIEW, json!({ "replyset": set.id }), context);
    assert_eq!(
        canonical_json(&refused["error"]).unwrap(),
        r#"{"code":"PREVIEW_TOO_LARGE","message":"the reply set's preview exceeds what one call can show whole","retryable":false,"suggestion":"Shorten the reply texts or split the replies into smaller reply sets."}"#
    );
}
