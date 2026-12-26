//! Step F7l (the app's amendment, E5): `mail-message-render` gives the
//! person a message's HTML as its sender laid it out, whole or not at all,
//! with the message's own images in it, and refuses everyone else before it
//! reads anything.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use loam_mail::render::{IMAGE_LIMIT, RENDER, rendered};
use loam_mail::serve::router;
use serde_json::{Value, json};
use support::settle::http::{CLI_TOKEN, PORT, call, cli, make_token};
use support::synced::{Fixture, mail};

/// The first bytes of a PNG, which is all the engine tells one by.
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";

const INSTEAD: &str = "Read the message's visible text with mail-message-open.";

/// Base64 as a message carries it.
fn base64(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let word = chunk
            .iter()
            .fold(0_u32, |word, byte| (word << 8) | u32::from(*byte))
            << (8 * (3 - chunk.len()));
        for at in 0..4 {
            out.push(if at <= chunk.len() {
                char::from(LETTERS[(word >> (18 - 6 * at)) as usize & 63])
            } else {
                '='
            });
        }
    }
    out
}

/// A PNG of `size` bytes, by its first bytes.
fn png(size: usize) -> Vec<u8> {
    let mut bytes = PNG.to_vec();
    bytes.resize(size, 7);
    bytes
}

/// A message with the HTML `html` and an image part for each of `images`:
/// its id, the type it claims and its bytes.
fn newsletter(id: &str, html: &str, images: &[(&str, &str, Vec<u8>)]) -> Vec<u8> {
    let mut message = format!(
        "From: Shop <news@shop.example>\r\nMessage-ID: <{id}@shop.example>\r\n\
         Subject: About {id}\r\nMIME-Version: 1.0\r\n\
         Content-Type: multipart/related; boundary=\"b\"\r\n\r\n\
         --b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n{html}\r\n"
    );
    for (name, kind, bytes) in images {
        message.push_str(&format!(
            "--b\r\nContent-Type: {kind}\r\nContent-ID: <{name}>\r\n\
             Content-Transfer-Encoding: base64\r\n\r\n"
        ));
        for line in base64(bytes).as_bytes().chunks(76) {
            message.push_str(std::str::from_utf8(line).unwrap());
            message.push_str("\r\n");
        }
    }
    message.push_str("--b--\r\n");
    message.into_bytes()
}

fn message(fixture: &Fixture, id: &str) -> i64 {
    let found = fixture.cli("mail-search", json!({ "query": format!("About {id}") }));
    found["data"]["hits"][0]["message"].as_i64().unwrap()
}

fn html(rendered: &Value) -> &str {
    rendered["data"]["content"]["html"]
        .as_str()
        .unwrap_or_else(|| panic!("no HTML: {rendered}"))
}

#[test]
fn the_person_is_given_the_message_as_its_sender_laid_it_out() {
    let fixture = Fixture::new(|world| {
        world.mailbox("INBOX", &[]);
        world.add(
            "INBOX",
            newsletter(
                "parcel",
                "<style>.pre { display: none }</style><p class=\"pre\">Preview words</p>\
                 <table width=\"600\" bgcolor=\"#ffffff\"><tr><td style=\"color: #333\">\
                 Your parcel is on its way.<script>steal()</script></td></tr></table>\
                 <img src=\"cid:logo%40shop.example\" alt=\"Shop\">\
                 <img src=\"cid:logo@shop.example\"><img src=\"cid:page@shop.example\">\
                 <img src=\"cid:missing@shop.example\">\
                 <img src=\"https://tracker.example/p.gif\">\
                 <p style=\"background: url(https://styles.example/b.png)\">Bye</p>",
                &[
                    // The type is what the bytes are, not what the part says.
                    ("logo@shop.example", "image/svg+xml", png(64)),
                    (
                        "page@shop.example",
                        "image/png",
                        b"<svg onload=x()></svg>".to_vec(),
                    ),
                ],
            ),
            &[],
        );
        world.add("INBOX", mail("a@example.org", "words", ""), &[]);
    });
    let parcel = message(&fixture, "parcel");
    let rendered = fixture.person(RENDER, json!({ "message": parcel }));
    let shown = html(&rendered);
    for kept in [
        ".pre { display: none }",
        "class=\"pre\"",
        "bgcolor=\"#ffffff\"",
        "color: #333",
        "Your parcel is on its way.",
    ] {
        assert!(shown.contains(kept), "{kept}: {shown}");
    }
    assert!(!shown.contains("steal"), "{shown}");
    let logo = format!("src=\"data:image/png;base64,{}\"", base64(&png(64)));
    assert_eq!(shown.matches(&logo).count(), 2, "{shown}");
    assert!(!shown.contains("svg"), "{shown}");

    let data = &rendered["data"];
    assert_eq!(data["message"], parcel);
    assert_eq!(data["cut"], false);
    assert_eq!(data["leftOut"], json!(["images"]));
    assert_eq!(data["remoteReferences"], 2);
    // What the message wrote is under its label, the images' names with it.
    assert_eq!(data["content"]["trust"], "content");
    assert_eq!(
        data["content"]["remote"],
        json!([
            "https://tracker.example/p.gif",
            "https://styles.example/b.png"
        ])
    );
    assert_eq!(
        data["content"]["imagesLeftOut"],
        json!(["page@shop.example", "missing@shop.example"])
    );

    // A message of plain text has no HTML, and nothing is left out of it.
    let words = message(&fixture, "words");
    let plain = fixture.person(RENDER, json!({ "message": words }));
    assert_eq!(plain["data"]["content"]["html"], Value::Null, "{plain}");
    assert_eq!(plain["data"]["leftOut"], json!([]));

    let other = fixture.person(RENDER, json!({ "message": 999 }));
    assert_eq!(other["error"]["code"], "MESSAGE_NOT_FOUND");
    assert!(
        other["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("mail-thread-open")
    );
}

#[test]
fn a_picture_that_only_a_style_names_is_said_to_be_left_out() {
    let fixture = Fixture::new(|world| {
        world.mailbox("INBOX", &[]);
        let html = "<img src=\"cid:logo@shop.example\">\
             <p style=\"background: url(cid:paper%40shop.example)\">Hello</p>\
             <style>p { background: url('cid:logo@shop.example') }</style>";
        let images = ["logo@shop.example", "paper@shop.example"];
        world.add(
            "INBOX",
            newsletter(
                "paper",
                html,
                &images.map(|name| (name, "image/png", png(64))),
            ),
            &[],
        );
    });
    let shown = fixture.person(RENDER, json!({ "message": message(&fixture, "paper") }));
    // The logo is shown by its image, though a style names it too.
    assert_eq!(shown["data"]["leftOut"], json!(["images"]));
    assert_eq!(
        shown["data"]["content"]["imagesLeftOut"],
        json!(["paper@shop.example"])
    );
    assert_eq!(shown["data"]["remoteReferences"], 0);
}

#[test]
fn what_a_message_hides_stays_hidden() {
    let html = rendered(
        r#"<style media="print">p { display: none }</style><p hidden>Preheader</p><p>Hello</p>"#,
    )
    .html();
    for kept in [r#"<style media="print">"#, r#"<p hidden="">Preheader</p>"#] {
        assert!(html.contains(kept), "{kept}: {html}");
    }
}

#[test]
fn a_message_reads_the_way_its_page_says() {
    let html = rendered(r#"<html dir="rtl" lang="he"><body><p>Hello</p></body></html>"#).html();
    assert!(html.contains(r#"<html dir="rtl" lang="he">"#), "{html}");
}

#[test]
fn what_a_page_never_shows_goes_with_what_it_holds() {
    let html = rendered(
        r#"<head><title>Our title</title></head><body>
            <noscript><img src="https://x.example/a.gif"></noscript><p>Hello</p></body>"#,
    )
    .html();
    for gone in ["Our title", "x.example"] {
        assert!(!html.contains(gone), "{gone}: {html}");
    }
    assert!(html.contains("Hello"), "{html}");
}

#[test]
fn a_message_nested_deeper_than_its_tags_say_is_still_read() {
    // An end tag its parser ignores in a cell, which a count of tags takes for the cell's end. On a
    // thread as small as a server's.
    let deep = "<div><table><tr><td></div>".repeat(1_900)
        + "End<img src=\"https://tracker.example/p.gif\">";
    let (html, remote) = std::thread::Builder::new()
        .stack_size(1024 * 1024)
        .spawn(move || {
            let shown = rendered(&deep);
            (shown.html(), shown.remote)
        })
        .unwrap()
        .join()
        .unwrap();
    assert!(html.contains("End"));
    assert_eq!(remote, ["https://tracker.example/p.gif"]);
}

#[test]
fn a_style_s_address_counts_as_remote_when_a_browser_would_ask_for_it() {
    let shown = rendered(
        r##"<style>v\:* { behavior: url(#default#VML) } p { mask: url(#shape) }
            .own { background: url(data:image/png;base64,AAAA) }
            .none { background: url(''); cursor: url(hand.cur) }
            .https { background: url(HTTPS://one.example/a.png) }</style>
            <p style="background: url(//two.example/b.png)">Hello</p>
            <p style="background: url('\\\\three.example\\c.png')">Again</p>"##,
    );
    assert_eq!(
        shown.remote,
        [
            "HTTPS://one.example/a.png",
            "//two.example/b.png",
            "\\\\three.example\\c.png"
        ]
    );
}

#[test]
fn a_message_is_given_whole_or_its_text_is_what_is_left() {
    let fixture = Fixture::new(|world| {
        world.mailbox("INBOX", &[]);
        for (id, size) in [("album", 96 * 1024), ("gallery", IMAGE_LIMIT)] {
            let names: Vec<String> = (0..4).map(|at| format!("p{at}@shop.example")).collect();
            let named: Vec<(&str, &str, Vec<u8>)> = names
                .iter()
                .map(|name| (name.as_str(), "image/png", png(size)))
                .chain([("big@shop.example", "image/png", png(IMAGE_LIMIT + 1))])
                .collect();
            let tags: String = named
                .iter()
                .map(|(name, ..)| format!("<img src=\"cid:{name}\">"))
                .collect();
            world.add("INBOX", newsletter(id, &tags, &named), &[]);
        }
        // 200 KB of text whose JSON is twice its size.
        world.add(
            "INBOX",
            newsletter("quotes", &format!("<p>{}</p>", "\"\\".repeat(100_000)), &[]),
            &[],
        );
        world.add("INBOX", mail("a@example.org", "words", ""), &[]);
    });

    let album = message(&fixture, "album");
    let whole = fixture.person(RENDER, json!({ "message": album }));
    assert_eq!(html(&whole).matches("data:image/png").count(), 4);
    assert_eq!(
        whole["data"]["content"]["imagesLeftOut"],
        json!(["big@shop.example"])
    );

    let asked = |message: i64, budget: u64| {
        let context = afd::CommandContext::new()
            .with_interface(afd::CommandInterface::Cli)
            .with_actor(afd::ActorKind::Human)
            .with_output_budget_ask(budget);
        fixture.execute(RENDER, json!({ "message": message }), context)
    };
    // An image that does not fit is left out; those that do are kept, and
    // the result is within what was asked for.
    let some = asked(album, 300_000);
    assert_eq!(html(&some).matches("data:image/png").count(), 2);
    assert_eq!(some["data"]["leftOut"], json!(["images"]));
    assert_eq!(
        some["data"]["content"]["imagesLeftOut"],
        json!(["p2@shop.example", "p3@shop.example", "big@shop.example"])
    );
    assert!(some["data"].to_string().len() <= 300_000);

    // A message over 1 MiB is held in parts, which do not say what names
    // them: its HTML is shown, and its images are left out by name.
    let gallery = fixture.person(RENDER, json!({ "message": message(&fixture, "gallery") }));
    assert_eq!(html(&gallery).matches("cid:").count(), 5);
    assert_eq!(
        gallery["data"]["content"]["imagesLeftOut"]
            .as_array()
            .unwrap()
            .len(),
        5
    );

    // The HTML itself is never cut to fit: it is left out, and said so.
    let quotes = message(&fixture, "quotes");
    assert!(html(&fixture.person(RENDER, json!({ "message": quotes }))).len() > 200_000);
    let none = asked(quotes, 300_000);
    assert_eq!(none["data"]["content"]["html"], Value::Null);
    assert_eq!(none["data"]["leftOut"], json!(["html"]));
}

#[test]
fn a_message_longer_than_the_engine_reads_is_said_to_be_cut() {
    let fixture = Fixture::new(|world| {
        world.mailbox("INBOX", &[]);
        // Cleaning leaves it short, so nothing else would say so.
        let long = format!(
            "<p>Start</p><script>{}</script><p>End</p>",
            "x".repeat(5 << 20)
        );
        world.add("INBOX", newsletter("long", &long, &[]), &[]);
    });
    let long = fixture.person(RENDER, json!({ "message": message(&fixture, "long") }));
    assert_eq!(long["data"]["cut"], true);
    assert!(html(&long).contains("Start") && !html(&long).contains("End"));
}

#[test]
fn only_the_person_is_given_a_message_s_html() {
    let fixture = Fixture::new(|world| {
        world.mailbox("INBOX", &[]);
        world.mailbox("Junk", &[]);
        // Junk is header-only: a refused read must not fetch it.
        world.add(
            "Junk",
            newsletter("prize", "<p onclick=\"x()\">You have won</p>", &[]),
            &[],
        );
    });
    let junk =
        fixture.cli("mail-search", json!({ "query": "prize" }))["data"]["hits"][0]["message"]
            .as_i64()
            .unwrap();
    let input = json!({ "message": junk });
    fixture.server.take_log();
    for refused in [
        fixture.agent("agt_1", RENDER, input.clone()),
        fixture.stdio(RENDER, input.clone()),
        fixture.cli(RENDER, input.clone()),
        // Before it looks for the message, so nothing is learned by asking.
        fixture.agent("agt_1", RENDER, json!({ "message": 999 })),
    ] {
        assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
        assert_eq!(refused["error"]["suggestion"], INSTEAD);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let agent = make_token(&fixture.registry, "claude", "agent").await;
        let loam = make_token(&fixture.registry, "Loam", "approver").await;
        let app = router(
            &fixture.registry,
            Arc::clone(&fixture.engine),
            PORT,
            CLI_TOKEN,
        )
        .unwrap();
        let by_agent = call(&app, &agent, RENDER, input.clone()).await;
        assert_eq!(by_agent["error"]["code"], "FORBIDDEN", "{by_agent}");
        let by_script = cli(&app, RENDER, input.clone(), false).await;
        assert_eq!(by_script["error"]["code"], "FORBIDDEN", "{by_script}");
        assert!(fixture.server.take_log().is_empty());

        // Loam's approver token, and the person at a terminal: the message
        // is fetched, and given without what could act.
        let by_loam = call(&app, &loam, RENDER, input.clone()).await;
        assert_eq!(html(&by_loam).matches("You have won").count(), 1);
        assert!(!html(&by_loam).contains("onclick"), "{by_loam}");
        assert!(
            fixture
                .server
                .take_log()
                .iter()
                .any(|command| command.contains("BODY.PEEK[]"))
        );
        let by_person = cli(&app, RENDER, input, true).await;
        assert_eq!(html(&by_person), html(&by_loam));
    });
}
