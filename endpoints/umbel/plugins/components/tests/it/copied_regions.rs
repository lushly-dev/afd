//! Copied regions are listed wherever a page's own code puts them (amendments A31.5 and A31.7),
//! by `components-brief` and `components-check` alike.
use crate::pattern_commands::add_saved_copy_patterns;
use crate::support;
use afd::{Actor, ActorKind, CommandInterface};
use serde_json::{Value, json};
use support::*;

const COPY: &str = "example/empty-collection/collection-empty";

fn revision(digit: char) -> String {
    format!("sha256:{}", digit.to_string().repeat(64))
}

fn section(reference: &str, digit: char) -> String {
    format!(
        "<section data-pattern-copy=\"{reference} {}\">x</section>",
        revision(digit)
    )
}

/// The example library with `empty-collection` and its copy at revision `1…`.
fn pack() -> Pack {
    let mut pack = Pack::example();
    add_saved_copy_patterns(&mut pack, &[]);
    pack
}

async fn check(fx: &Fx, input: Value) -> Value {
    let context = fx
        .host
        .host()
        .context(Actor::new(ActorKind::Test).with_id("testkit"))
        .with_interface(CommandInterface::Mcp);
    serde_json::to_value(
        fx.host
            .host()
            .registry()
            .execute("components-check", input, Some(context))
            .await,
    )
    .unwrap()
}

fn states(copies: &Value) -> Vec<(&str, u64)> {
    copies
        .as_array()
        .unwrap()
        .iter()
        .map(|copy| {
            (
                copy["state"].as_str().unwrap(),
                copy["line"].as_u64().unwrap(),
            )
        })
        .collect()
}

/// Both commands list the one outdated region in each source.
async fn lists_the_region(sources: &[String]) {
    let fx = pack().host();
    for source in sources {
        let input = json!({ "source": source });
        let briefed = fx.brief(input.clone()).await;
        assert_eq!(
            states(&data(&briefed)["content"]["copies"]),
            [("differs", 1)],
            "{source}"
        );
        let checked = check(&fx, input).await;
        assert_eq!(states(&data(&checked)["copies"]), [("differs", 1)]);
    }
}

#[tokio::test]
async fn a_region_inside_a_start_tag_s_expression_is_listed() {
    let region = section(COPY, '2');
    lists_the_region(&[
        format!("<Route path=\"/\" element={{{region}}} />"),
        format!("<example-field .empty=${{() => html`{region}`}}></example-field>"),
    ])
    .await;
}

#[tokio::test]
async fn a_region_after_a_stray_quote_in_prose_or_code_is_listed() {
    let region = section(COPY, '2');
    lists_the_region(&[
        format!("It is <p ') {region}"),
        format!("if (a <b && c === '\"') {{}} {region}"),
    ])
    .await;
}

#[tokio::test]
async fn a_region_on_a_unicode_custom_element_is_listed() {
    let region = section(COPY, '2').replace("section", "x-é");
    lists_the_region(&[region]).await;
}

#[tokio::test]
async fn a_region_after_a_comment_opening_in_a_script_is_listed() {
    let region = section(COPY, '2');
    lists_the_region(&[
        format!("if (html.startsWith('<!--')) return; {region} <!-- footer -->"),
        format!("if (/^<!--/.test(html)) return; {region} <!-- footer -->"),
    ])
    .await;
}

#[tokio::test]
async fn a_region_in_a_script_s_escaped_string_or_a_jsx_literal_is_listed() {
    let region = section(COPY, '2');
    lists_the_region(&[
        format!("el.innerHTML = \"{}\";", region.replace('"', "\\\"")),
        format!(
            "<p data-pattern-copy={{\"{COPY} {}\"}}>x</p>",
            revision('2')
        ),
    ])
    .await;
}

#[tokio::test]
async fn a_region_after_a_malformed_marking_comment_is_listed() {
    let region = section(COPY, '2');
    lists_the_region(&[
        format!("if (s.includes('<!-- pattern-copy:')) go(); {region} <!-- footer -->"),
        format!("<p title=\"'<!-- pattern-copy: x\">{region}<!-- footer -->"),
    ])
    .await;
}

#[tokio::test]
async fn a_marking_comment_that_stops_before_its_end_is_not_listed() {
    let open = format!("<!-- pattern-copy: {COPY} {} --", revision('1'));
    lists_the_region(&[
        format!("{open}{}", section(COPY, '2')),
        format!("{open}<!-- pattern-copy: {COPY} {} -->", revision('2')),
    ])
    .await;
}

#[tokio::test]
async fn a_region_after_a_comment_opening_in_an_attribute_s_value_is_listed() {
    let region = section(COPY, '2');
    lists_the_region(&[format!(
        "<input placeholder=\"Type <!-- to start\">{region}<!-- footer -->"
    )])
    .await;
}

#[tokio::test]
async fn a_region_marked_by_a_template_s_literal_is_listed() {
    let marker = format!("{COPY} {}", revision('2'));
    lists_the_region(&[
        format!("<p data-pattern-copy={{`{marker}`}}>x</p>"),
        format!("<p data-pattern-copy=${{\"{marker}\"}}>x</p>"),
    ])
    .await;
}

#[tokio::test]
async fn a_check_s_note_says_revisions_were_compared_only_when_copies_are_listed() {
    let fx = pack().host();
    let note = |result: &Value| data(result)["note"].as_str().unwrap().to_owned();
    let marked = note(&check(&fx, json!({ "source": section(COPY, '1') })).await);
    assert!(
        marked.contains("each copied region's marked revision"),
        "{marked}"
    );
    let plain = note(&check(&fx, json!({ "source": "<example-field></example-field>" })).await);
    assert!(!plain.contains("copied region"), "{plain}");
}
