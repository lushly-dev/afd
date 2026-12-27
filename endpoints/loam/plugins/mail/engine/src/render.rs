//! `mail-message-render` (the app's amendment, E5): a message as its sender
//! laid it out, for a person to look at in a frame that runs nothing and
//! loads nothing.
//!
//! `html.rs`'s [`crate::html::clean`] leaves out every style, so it reads as
//! plain blocks. This keeps the message's own styles and layout, and so what
//! they hide stays hidden, and leaves out what could act: scripts, forms and
//! frames. Whoever shows it must still refuse every request, since a style or
//! an image names addresses. Those are listed, never loaded.
//!
//! The HTML is a whole document, since a message often sets its colours on
//! its `body`: without that, light text meant for a dark page is lost.
//!
//! It goes to the person alone: at a terminal, or through an approver over
//! HTTP. An agent reads a message's visible text, never this.

use std::borrow::Cow;
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, JsonSchemaType,
    failure, success,
};
use async_trait::async_trait;
use html5ever::serialize::{SerializeOpts, serialize};
use html5ever::tendril::TendrilSink;
use mail_parser::{MessageParser, PartKind};
use markup5ever_rcdom::{Handle, NodeData, RcDom, SerializableHandle};
use serde_json::{Value, json};

use crate::commands::store_failure;
use crate::derive::{DEPTH_LIMIT, MESSAGE_LIMIT, PARTS_LIMIT, sniff};
use crate::engine::Engine;
use crate::fetch::fetch_body;
use crate::html::{HTML_LIMIT, REMOTE_LIMIT, bound, cut_text, loaded_by};
use crate::read::{
    MOST_BUDGET, base64, budget, content, fetch_failure, fits, measured, message_not_found,
    parameter, read_exposure, required, spare, too_small,
};
use crate::screening::person_at_terminal;
use crate::store::MessageId;

/// The name of the command.
pub const RENDER: &str = "mail-message-render";

/// The largest image of a message that is put into its HTML, in bytes.
pub const IMAGE_LIMIT: usize = 256 * 1024;

/// Tags a message lays itself out with that `ammonia` leaves out.
const LAYOUT_TAGS: &[&str] = &["big", "font", "style", "tfoot"];

/// Tags left out with all they hold, which is never shown.
const UNSHOWN_TAGS: &[&str] = &["noscript", "template", "title"];

/// Attributes that only say how an element looks, or name it for a style.
const LAYOUT_ATTRIBUTES: &[&str] = &[
    "align",
    "bgcolor",
    "border",
    "cellpadding",
    "cellspacing",
    "class",
    "color",
    "dir",
    "face",
    "height",
    "hidden",
    "id",
    "nowrap",
    "size",
    "style",
    "valign",
    "width",
];

/// A message's HTML, cleaned to be shown as its sender laid it out.
pub struct Rendered {
    dom: RcDom,
    /// What it would load from the network: images, and what its styles name.
    pub remote: Vec<String>,
    /// Whether its end was past what the engine reads, and left out.
    pub cut: bool,
    /// Its images that are parts of the message, each with the part's id.
    images: Vec<(Handle, String)>,
    /// The parts of the message its styles name, which are not put in.
    styled: Vec<String>,
}

/// Cleans `html` with its styles kept. This never fails: what cannot be
/// parsed is left out.
#[must_use]
pub fn rendered(html: &str) -> Rendered {
    let (read, cut) = bound(cut_text(html, HTML_LIMIT));
    let mut builder = ammonia::Builder::default();
    builder
        .rm_clean_content_tags(&["style"])
        .add_clean_content_tags(UNSHOWN_TAGS)
        .add_tags(LAYOUT_TAGS)
        .add_generic_attributes(LAYOUT_ATTRIBUTES)
        // Without it, a sheet for print or a dark screen applies to every one.
        .add_tag_attributes("style", &["media"])
        .link_rel(Some("noopener noreferrer nofollow"))
        .url_relative(ammonia::UrlRelative::Deny)
        .add_url_schemes(&["cid"]);
    let cleaned = builder.clean(read).to_string();
    let dom = parsed(&cleaned);
    // Cleaning reads a fragment, which has no `html` or `body` of its own.
    let written = parsed(read);
    for path in [&["html"][..], &["html", "body"]] {
        if let (Some(from), Some(to)) = (at(&written.document, path), at(&dom.document, path))
            && let (NodeData::Element { attrs: from, .. }, NodeData::Element { attrs: to, .. }) =
                (&from.data, &to.data)
        {
            *to.borrow_mut() = from
                .borrow()
                .iter()
                .filter(|attribute| {
                    let name = &*attribute.name.local;
                    matches!(name, "lang" | "text") || LAYOUT_ATTRIBUTES.contains(&name)
                })
                .cloned()
                .collect();
        }
    }
    let document = dom.document.clone();
    let mut shown = Rendered {
        dom,
        remote: Vec::new(),
        cut: cut || html.len() > HTML_LIMIT,
        images: Vec::new(),
        styled: Vec::new(),
    };
    walk(&document, &mut shown);
    shown
}

fn parsed(html: &str) -> RcDom {
    html5ever::parse_document(RcDom::default(), html5ever::ParseOpts::default()).one(html)
}

/// The element of a document that `path` names, each a child of the one before.
fn at(document: &Handle, path: &[&str]) -> Option<Handle> {
    path.iter().try_fold(document.clone(), |parent, tag| {
        let children = parent.children.borrow();
        let named = children.iter().find(
            |child| matches!(&child.data, NodeData::Element { name, .. } if &*name.local == *tag),
        );
        named.cloned()
    })
}

/// Finds the message's own images, and what its elements and its styles would
/// load. A loop, since a parser nests a message's elements
/// deeper than [`bound`] counts, and a recursion as deep would end the process.
fn walk(document: &Handle, shown: &mut Rendered) {
    let mut waiting = vec![document.clone()];
    while let Some(node) = waiting.pop() {
        loaded_by(&node, &mut shown.remote);
        if let NodeData::Element { name, attrs, .. } = &node.data {
            for attribute in attrs.borrow().iter() {
                match &*attribute.name.local {
                    "style" => shown.style(&attribute.value),
                    "src" if &*name.local == "img" => {
                        if let Some(part) = part_named(&attribute.value) {
                            shown.images.push((node.clone(), part));
                        }
                    }
                    _ => {}
                }
            }
            if &*name.local == "style" {
                for child in node.children.borrow().iter() {
                    if let NodeData::Text { contents } = &child.data {
                        shown.style(&contents.borrow());
                    }
                }
            }
        }
        waiting.extend(node.children.borrow().iter().rev().cloned());
    }
}

/// The part a `cid:` address names, its percent escapes read.
fn part_named(address: &str) -> Option<String> {
    let plain: String = address
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let plain = plain.trim();
    let named = plain
        .get(..4)
        .filter(|scheme| scheme.eq_ignore_ascii_case("cid:"))
        .map(|_| &plain.as_bytes()[4..])?;
    let mut bytes = Vec::with_capacity(named.len());
    let mut at = 0;
    while at < named.len() {
        let escaped = (named[at] == b'%')
            .then(|| named.get(at + 1..at + 3))
            .flatten()
            .and_then(|digits| std::str::from_utf8(digits).ok())
            .and_then(|digits| u8::from_str_radix(digits, 16).ok());
        bytes.push(escaped.unwrap_or(named[at]));
        at += if escaped.is_some() { 3 } else { 1 };
    }
    String::from_utf8(bytes).ok()
}

impl Rendered {
    /// The HTML as it now is.
    #[must_use]
    pub fn html(&self) -> String {
        let mut out = Vec::new();
        let document: SerializableHandle = self.dom.document.clone().into();
        // Writing to memory does not fail, and what is written is text.
        let _ = serialize(&mut out, &document, SerializeOpts::default());
        String::from_utf8(out).unwrap_or_default()
    }

    /// Lists what a style sheet or a declaration would load: a part of the
    /// message, or a remote reference.
    fn style(&mut self, text: &str) {
        let mut named = Vec::new();
        crate::css::addresses(text, REMOTE_LIMIT, &mut named);
        for address in named {
            match part_named(&address) {
                Some(part) if self.styled.contains(&part) => {}
                Some(part) => self.styled.push(part),
                None if requested(&address) && self.remote.len() < REMOTE_LIMIT => {
                    self.remote.push(address);
                }
                None => {}
            }
        }
        self.styled.truncate(REMOTE_LIMIT);
    }

    /// The parts its images name, each once, and how many images name it.
    fn named(&self) -> Vec<(String, usize)> {
        let mut named: Vec<(String, usize)> = Vec::new();
        for (_, part) in &self.images {
            match named.iter_mut().find(|(known, _)| known == part) {
                Some((_, times)) => *times += 1,
                None => named.push((part.clone(), 1)),
            }
        }
        named
    }

    /// Gives every image that names `part` the address `data`.
    fn place(&self, part: &str, data: &str) {
        for (image, _) in self.images.iter().filter(|(_, named)| named == part) {
            if let NodeData::Element { attrs, .. } = &image.data {
                for attribute in attrs.borrow_mut().iter_mut() {
                    if &*attribute.name.local == "src" {
                        attribute.value = data.into();
                    }
                }
            }
        }
    }
}

/// The result: `html` is null for a message with none, and for one whose
/// HTML does not fit, which `leftOut` says.
fn result(
    message: MessageId,
    html: Option<&str>,
    shown: Option<&Rendered>,
    left_out: &[&str],
    images_left_out: &[String],
) -> Value {
    let remote = shown.map_or(&[][..], |shown| &shown.remote);
    json!({
        "message": message.0,
        "cut": shown.is_some_and(|shown| shown.cut),
        "remoteReferences": remote.len(),
        "leftOut": left_out,
        "content": content(json!({
            "html": html,
            "remote": remote,
            "imagesLeftOut": images_left_out,
        })),
    })
}

/// Whether a browser would ask the network for `address`, as a style writes
/// it: not a picture written out in it, a name such as `#default#VML`, or an
/// address of no page.
fn requested(address: &str) -> bool {
    let plain: String = address
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .take(6)
        .map(|c| {
            if c == '\\' {
                '/'
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect();
    ["http:", "https:", "//"]
        .iter()
        .any(|start| plain.starts_with(start))
}

/// The HTML of a whole message as written, when it has some, with enough of a
/// part that is over [`HTML_LIMIT`] for [`rendered`] to say its end is cut.
/// This never fails or panics.
fn written(whole: &[u8]) -> Option<String> {
    if whole.len() > MESSAGE_LIMIT {
        return None;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let message = parser().parse(whole)?;
        let html: Vec<String> = message
            .html_body()
            .filter(|part| matches!(part.kind(), PartKind::Html))
            // A character is at most four bytes, so what is cut there is still over the limit.
            .filter_map(|part| part.text_prefix_bytes(HTML_LIMIT + 4))
            .map(Cow::into_owned)
            .collect();
        (!html.is_empty()).then(|| html.join("\n"))
    }))
    .unwrap_or_default()
}

fn parser() -> MessageParser {
    MessageParser::new()
        .max_depth(DEPTH_LIMIT + 1)
        .max_parts(PARTS_LIMIT + 1)
}

/// An image that is a part of a message, as its bytes show it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct NamedImage {
    /// Its type by its first bytes, whatever the message says it is.
    kind: &'static str,
    /// Its bytes, decoded.
    bytes: Vec<u8>,
}

/// The images of a whole message that its parts' ids (`Content-ID`) give
/// `names`, each of at most `limit` bytes and of a type every browser draws.
/// This never fails or panics.
fn named_images(whole: &[u8], names: &[String], limit: usize) -> HashMap<String, NamedImage> {
    if whole.len() > MESSAGE_LIMIT || names.is_empty() {
        return HashMap::new();
    }
    catch_unwind(AssertUnwindSafe(|| {
        let mut found = HashMap::new();
        let Some(message) = parser().parse(whole) else {
            return found;
        };
        for part in message.root().parts() {
            let Some(name) = part
                .content_id()
                .filter(|id| names.iter().any(|name| name == id) && !found.contains_key(*id))
            else {
                continue;
            };
            if part.decoded_len() > limit {
                continue;
            }
            let bytes = part.decoded().into_owned();
            if let Some(kind @ ("image/png" | "image/jpeg" | "image/gif" | "image/webp")) =
                sniff(&bytes)
            {
                found.insert(name.to_string(), NamedImage { kind, bytes });
            }
        }
        found
    }))
    .unwrap_or_default()
}

/// Composes the result for `whole`, the message's bytes, within `budget`:
/// the HTML whole or not at all, then each of its own images, in order,
/// while one is small enough and fits.
fn compose(message: MessageId, whole: &[u8], budget: usize) -> Result<Value, Box<CommandError>> {
    let Some(html) = written(whole) else {
        return Ok(result(message, None, None, &[], &[]));
    };
    let shown = rendered(&html);
    let named = shown.named();
    let names: Vec<String> = named.iter().map(|(part, _)| part.clone()).collect();
    // A part that a style names is said to be left out, unless an image shows it.
    let mut left: Vec<String> = shown.styled.clone();
    left.retain(|part| !names.contains(part));
    let all: Vec<String> = names.iter().chain(&left).cloned().collect();
    // Measured with every image left out and named, the most its own fields
    // can take.
    let bare = result(
        message,
        Some(&shown.html()),
        Some(&shown),
        &["images"],
        &all,
    );
    if !fits(&bare, budget) {
        let without = result(message, None, Some(&shown), &["html"], &[]);
        return if fits(&without, budget) {
            Ok(without)
        } else {
            Err(Box::new(too_small(budget)))
        };
    }
    let mut room = spare(&bare, budget);
    let found: HashMap<String, NamedImage> = named_images(whole, &names, IMAGE_LIMIT);
    for (part, times) in named {
        let data = found
            .get(&part)
            .map(|image| format!("data:{};base64,{}", image.kind, base64(&image.bytes)));
        match data {
            Some(data) if data.len().saturating_mul(times) <= room => {
                room -= data.len() * times;
                shown.place(&part, &data);
            }
            _ => left.push(part),
        }
    }
    let left_out: &[&str] = if left.is_empty() { &[] } else { &["images"] };
    let whole = result(message, Some(&shown.html()), Some(&shown), left_out, &left);
    debug_assert!(measured(&whole) <= budget);
    Ok(whole)
}

struct MessageRender {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for MessageRender {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let engine = &self.engine;
        // Before anything is read: this is for the person's eyes.
        if !person_at_terminal(&context) && !crate::is_approver(engine, &context) {
            return failure(
                CommandError::new(
                    "FORBIDDEN",
                    "a message's HTML is shown to the person alone, at a terminal or in Loam",
                )
                .with_suggestion("Read the message's visible text with mail-message-open."),
            );
        }
        let message = match required(&input, "message") {
            Ok(message) => MessageId(message),
            Err(error) => return failure(*error),
        };
        let listed = match engine.with_store(|store| store.message_listed(message)) {
            Ok(Some(listed)) => listed,
            Ok(None) => return failure(message_not_found()),
            Err(error) => return failure(store_failure(&error)),
        };
        if !listed.held_whole
            && !listed.held_in_parts
            && let Err(error) = fetch_body(engine, message, context.clock().now()).await
        {
            return failure(fetch_failure(&error));
        }
        let whole = match engine.with_store(|store| store.body_bytes(message)) {
            Ok(whole) => whole.unwrap_or_default(),
            Err(error) => return failure(store_failure(&error)),
        };
        match compose(message, &whole, budget(&context, MOST_BUDGET)) {
            Ok(data) => success(data),
            Err(error) => failure(*error),
        }
    }
}

/// `mail-message-render`: a message's cleaned HTML with its styles and its
/// own images, whole or not at all, for the person alone.
#[must_use]
pub fn message_render(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        RENDER,
        "Give a message's cleaned HTML as its sender laid it out, for the person to look at",
        vec![parameter(
            "message",
            JsonSchemaType::Integer,
            "The message, by id",
            true,
        )],
        MessageRender { engine },
    )
    .with_output_budget(MOST_BUDGET, MOST_BUDGET)
    .with_expose(read_exposure())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn a_message_keeps_its_layout_and_loses_what_could_act() {
        let shown = rendered(
            r##"<html><head><style>.gone { display: none } td { color: red }</style>
                <script>steal()</script></head>
                <body><table bgcolor="#eeeeee" cellpadding="8" width="600"><tr>
                <td class="gone" style="font-size: 14px" onclick="x()">Hello</td></tr></table>
                <font color="blue" face="Georgia">Bye</font>
                <form action="https://evil.example/"><input name="password"></form>
                <iframe src="https://evil.example/"></iframe><object data="x"></object>
                <a href="javascript:x()">one</a><a href="https://shop.example/">two</a></body></html>"##,
        );
        let html = shown.html();
        for kept in [
            ".gone { display: none }",
            "bgcolor=\"#eeeeee\"",
            "cellpadding=\"8\"",
            "class=\"gone\"",
            "style=\"font-size: 14px\"",
            "face=\"Georgia\"",
            "https://shop.example/",
        ] {
            assert!(html.contains(kept), "{kept}: {html}");
        }
        for gone in [
            "script", "steal", "onclick", "<form", "<input", "iframe", "object", "evil",
        ] {
            assert!(!html.contains(gone), "{gone}: {html}");
        }
        assert!(shown.remote.is_empty() && !shown.cut);
    }

    #[test]
    fn a_message_keeps_the_colours_and_the_direction_of_its_page() {
        let shown = rendered(
            r##"<html dir="rtl" lang="he" manifest="x"><head></head>
               <body bgcolor="#111111" text="white" onload="x()" class="dark"
                 background="https://one.example/" style="background: url(https://two.example/)">
               <p>Light words</p></body></html>"##,
        );
        let html = shown.html();
        assert!(
            html.contains(r#"<html dir="rtl" lang="he">"#)
                && html.contains(r##"<body bgcolor="#111111" text="white" class="dark" style="##),
            "{html}"
        );
        assert!(
            !html.contains("onload") && !html.contains("one.example"),
            "{html}"
        );
        assert_eq!(shown.remote, vec!["https://two.example/".to_string()]);
    }

    #[test]
    fn what_a_message_would_load_is_listed_from_its_images_and_its_styles() {
        let shown = rendered(
            r#"<style>@import "https://one.example/a.css"; @import url(https://two.example/b.css);
                 @font-face { font-family: x; src: url("https://three.example/x.woff") }
                 p { background: image-set("https://four.example/p.png" 1x) }</style>
               <p style="background-image: url('https://five.example/p.gif')">Hi</p>
               <p style="content: 'https://words.example/'">Bye</p>
               <img src="https://six.example/p.gif"><img src="cid:logo@example.com">"#,
        );
        // In the order the message names them.
        let hosts = ["one", "two", "three", "four", "five", "six"];
        assert_eq!(shown.remote.len(), hosts.len(), "{:?}", shown.remote);
        for (reference, host) in shown.remote.iter().zip(hosts) {
            assert!(reference.contains(host), "{host}: {:?}", shown.remote);
        }
    }

    #[test]
    fn an_image_of_the_message_is_named_by_its_part() {
        assert_eq!(
            part_named("cid:logo%40example.com").as_deref(),
            Some("logo@example.com")
        );
        assert_eq!(part_named(" CID:a%zz%4").as_deref(), Some("a%zz%4"));
        assert_eq!(part_named("c\tid:x").as_deref(), Some("x"));
        assert_eq!(part_named("https://example.com/"), None);
        assert_eq!(part_named("é"), None);
        let shown = rendered(r#"<img src="cid:a"><p>x</p><img src="cid:a"><img src="cid:b">"#);
        assert_eq!(
            shown.named(),
            vec![("a".to_string(), 2), ("b".to_string(), 1)]
        );
        shown.place("a", "data:image/png;base64,AA==");
        let html = shown.html();
        assert_eq!(html.matches("data:image/png").count(), 2, "{html}");
        assert!(
            html.contains("cid:b") && !html.contains("cid:a\""),
            "{html}"
        );
    }

    #[test]
    fn html_past_what_the_engine_reads_says_so() {
        let long = format!("<p>start</p>{}<p>end</p>", "<i>".repeat(40));
        let shown = rendered(&long);
        assert!(shown.cut);
        assert!(shown.html().contains("start") && !shown.html().contains("end"));
    }
}
