//! Step F7j, fix pass 6 (the app's amendment, E2): `mail-replyset-send` and
//! `mail-replyset-preview` take no `replies`, as on `main`. A caller that
//! passes one anyway, such as a terminal from before the part commands
//! forwarding to this server, is answered for the whole set: the preview
//! shows every unsent reply, the send is held as the whole set's and sends
//! every reply, so what is shown is what is sent.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::{ActorKind, CommandContext, CommandInterface, canonical_json, fixed_clock};
use serde_json::{Value, json};
use support::parts::{PREVIEW, SEND, sent_to, world, written};
use support::synced::Fixture;

/// Every recipient of the set, in its order.
const EVERYONE: [&str; 3] = ["ada@example.com", "bea@example.org", "cy@example.net"];

#[test]
fn the_whole_preview_ignores_replies() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let clock = fixed_clock(0);
    let preview = |input| {
        fixture.execute(
            PREVIEW,
            input,
            CommandContext::new()
                .with_interface(CommandInterface::Cli)
                .with_actor(ActorKind::Human)
                .with_clock(clock.clone()),
        )
    };
    let plain = preview(json!({ "replyset": set.id, "revision": set.revision }));
    assert_eq!(plain["success"], true, "{plain}");
    assert_eq!(plain["metadata"]["executionTimeMs"], json!(0), "{plain}");
    for replies in [json!([set.cy]), json!(null), json!([]), json!("x")] {
        let given = preview(json!({
            "replyset": set.id,
            "revision": set.revision,
            "replies": replies,
        }));
        assert_eq!(
            canonical_json(&given).unwrap(),
            canonical_json(&plain).unwrap(),
            "{replies}"
        );
    }
}

#[test]
fn the_whole_send_ignores_replies() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "revision": set.revision, "replies": [set.cy] });
    let held = fixture.person(SEND, args.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    assert_eq!(
        held["error"]["details"]["summary"],
        format!(
            "Send reply set {} from account {}: 3 replies",
            set.id, fixture.account.id.0
        ),
        "{held}"
    );
    let token = held["error"]["details"]["approvalToken"].as_str().unwrap();
    let context = CommandContext::new()
        .with_interface(CommandInterface::Cli)
        .with_actor(ActorKind::Human)
        .with_approval(token.to_string());
    let sent = fixture.execute(SEND, args, context);
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["data"]["state"], "sent", "{sent}");
    assert_eq!(sent_to(&fixture), EVERYONE);
}

#[test]
fn the_whole_send_at_the_terminal_shows_and_sends_every_reply() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "replies": [set.cy] }).to_string();
    let (status, out, err, asked) = fixture.terminal(&[SEND, &args], true);
    assert_eq!(status, 0, "{out}{err}");
    assert_eq!(asked.len(), 1, "{asked:?}");
    for address in EVERYONE {
        assert!(err.contains(address), "{address}: {err}");
    }
    assert!(!err.contains("not in this send"), "{err}");
    let result: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(result["data"]["state"], "sent", "{result}");
    assert_eq!(sent_to(&fixture), EVERYONE);
}
