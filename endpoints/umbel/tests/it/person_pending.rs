//! The list of pending decisions on the hosted person page (the Ideas host-review specification,
//! section 5; step H2): `GET <path>/d/` logs the person in for the list alone and shows only their
//! own pending, unexpired decisions, each linking to its page, with no preview run. A login to the
//! list decides nothing.
use crate::support;
use serde_json::json;
use support::person::{
    Asked, ORIGIN, Page, asked, authorize, call, clears, decide, decide_as, open,
};
use umbel_testkit_idp::ScriptedLogin;

async fn begin(page: &Page, subject: &str, proposal: &str) -> Asked {
    asked(
        &call(
            &page.client,
            &page.token(subject),
            "gate-approve",
            json!({ "proposal": proposal }),
            json!({}),
            true,
        )
        .await,
    )
}

#[tokio::test]
async fn the_list_shows_only_the_viewers_pending_unexpired_decisions() {
    let page = Page::start().await;
    let old = begin(&page, "ada", "p-old").await;
    page.clock.advance(300_000);
    page.host.check_person_logins().await;
    let live = begin(&page, "ada", "p-live").await;
    let declined = begin(&page, "ada", "p-declined").await;
    let other = begin(&page, "bo", "p-other").await;
    let decided = decide_as(&page, &page.client, &declined.path(), "ada", "decline").await;
    assert_eq!(decided.status, 200, "{}", decided.text);
    // `old` expires; `live` does not.
    page.clock.advance(301_000);
    page.host.check_person_logins().await;
    let previews = page.seen.runs("gate-preview");

    // The list's address starts a login of its own, at the page's one namespace.
    let opened = open(&page.client, "/mcp/d/").await;
    page.script(ScriptedLogin::user("ada"));
    let back = authorize(&page.kit, &opened.location).await;
    let cookie = opened.cookie_header();
    let list = page.client.get(&back, &[("cookie", cookie.as_str())]).await;
    assert_eq!(list.status, 200, "{}", list.text);
    // The list is all this login was for: its cookie goes with it.
    assert!(clears(&list, &opened), "{:?}", list.headers);
    assert!(
        list.text.contains("Signed in as <b>corp/ada</b>"),
        "{}",
        list.text
    );
    assert!(
        list.text
            .contains(&format!("href=\"/mcp/d/{}\"", live.id())),
        "{}",
        list.text
    );
    assert!(list.text.contains("<code>gate-approve</code>"));
    // Each row names its decision's id, which a pending-list refusal names too (A53).
    assert!(
        list.text
            .contains(&format!("<td><code>{}</code></td>", live.id())),
        "{}",
        list.text
    );
    assert!(list.text.contains("main"));
    for gone in [&old, &declined, &other] {
        assert!(!list.text.contains(&gone.id()), "{}", list.text);
    }
    // No preview is run for the list.
    assert_eq!(page.seen.runs("gate-preview"), previews);
    // The list login decides nothing: it is no login of any decision.
    let login = opened.location.clone();
    let login_id = support::person::query_value(&login, "state")
        .unwrap()
        .split('.')
        .next()
        .unwrap()
        .to_owned();
    let refused = decide(
        &page.client,
        &live.id(),
        &format!("login={login_id}&csrf=x&decision=approve"),
        Some(&cookie),
        Some(ORIGIN),
    )
    .await;
    assert_eq!(refused.status, 403);

    // Bo's list is bo's.
    let opened = open(&page.client, "/mcp/d/").await;
    page.script(ScriptedLogin::user("bo"));
    let back = authorize(&page.kit, &opened.location).await;
    let cookie = opened.cookie_header();
    let list = page.client.get(&back, &[("cookie", cookie.as_str())]).await;
    assert_eq!(list.status, 200, "{}", list.text);
    assert!(list.text.contains(&other.id()), "{}", list.text);
    assert!(!list.text.contains(&live.id()), "{}", list.text);
}

#[tokio::test]
async fn the_list_names_a_namespace_the_page_serves() {
    let page = Page::start().await;
    let named = open(&page.client, "/mcp/d/?namespace=corp").await;
    assert!(named.location.contains("state="), "{}", named.location);
    for path in ["/mcp/d/?namespace=else", "/mcp/d/?other=1"] {
        let refused = page.client.get(path, &[]).await;
        assert_eq!(refused.status, 404, "{path}");
    }
    let posted = page
        .client
        .send(page.client.request("POST", "/mcp/d/", &[], String::new()))
        .await;
    assert_eq!(posted.status, 405);
    // Nothing waiting: the list says so.
    let opened = open(&page.client, "/mcp/d/").await;
    page.script(ScriptedLogin::user("ada"));
    let back = authorize(&page.kit, &opened.location).await;
    let list = page
        .client
        .get(&back, &[("cookie", opened.cookie_header().as_str())])
        .await;
    assert_eq!(list.status, 200, "{}", list.text);
    assert!(
        list.text.contains("Nothing is waiting for you."),
        "{}",
        list.text
    );
}

/// A failed sign-in clears its cookie, and is recorded before the page answers. A trigger holds
/// that write for a while, so an answer that did not wait for it would come first.
#[tokio::test]
async fn a_failed_sign_in_is_recorded_before_the_answer_which_clears_its_cookie() {
    let page = Page::start().await;
    let live = begin(&page, "ada", "p-live").await;
    let store =
        rusqlite::Connection::open(page.dir.path().join("state/shared/person.sqlite3")).unwrap();
    store
        .execute_batch(
            "CREATE TRIGGER slow_failure BEFORE UPDATE ON logins WHEN NEW.status = 'failed'
             BEGIN
                 SELECT count(*) FROM (
                     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000000)
                     SELECT i FROM n
                 );
             END;",
        )
        .unwrap();
    // The provider refuses a login to the list, then one to a decision.
    for path in ["/mcp/d/".to_owned(), live.path()] {
        let opened = open(&page.client, &path).await;
        let state = opened.state();
        let back = format!("/mcp/d/return?error=access_denied&state={state}");
        let cookie = opened.cookie_header();
        let failed = page.client.get(&back, &[("cookie", cookie.as_str())]).await;
        let status: String = store
            .query_row(
                "SELECT status FROM logins WHERE id = ?1",
                [state.split('.').next().unwrap()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(failed.status, 400, "{path}: {}", failed.text);
        assert_eq!(status, "failed", "{path}");
        assert!(clears(&failed, &opened), "{path}: {:?}", failed.headers);
    }
}

/// A sign-in the provider passed but the store cannot record is a failed one too.
#[tokio::test]
async fn a_sign_in_the_store_cannot_record_fails_and_clears_its_cookie() {
    let page = Page::start().await;
    let live = begin(&page, "ada", "p-live").await;
    let store =
        rusqlite::Connection::open(page.dir.path().join("state/shared/person.sqlite3")).unwrap();
    store
        .execute_batch(
            "CREATE TRIGGER no_success BEFORE UPDATE ON logins WHEN NEW.status = 'verified'
             BEGIN SELECT RAISE(ABORT, 'refused by the test'); END;",
        )
        .unwrap();
    for path in ["/mcp/d/".to_owned(), live.path()] {
        page.script(ScriptedLogin::user("ada"));
        let failed = support::person::login(&page, &page.client, &path).await;
        assert_eq!(failed.page.status, 503, "{path}: {}", failed.page.text);
        assert!(
            clears(&failed.page, &failed.opened),
            "{path}: {:?}",
            failed.page.headers
        );
        let state = failed.opened.state();
        let status: String = store
            .query_row(
                "SELECT status FROM logins WHERE id = ?1",
                [state.split('.').next().unwrap()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "failed", "{path}");
    }
}

/// The list on the local page, which has no login (section 5, "on the local page for the local
/// person"; the follow-up of step H2): `GET /d/` lists the local person's pending, unexpired
/// decisions, each linking to its page, with no sign-in and no preview run.
#[tokio::test]
async fn the_local_page_lists_the_local_persons_pending_decisions_without_a_login() {
    use support::local::{Local, decide, decision_of};
    let local = Local::start().await;
    let old = decision_of(
        &local
            .call("gate-approve", json!({ "proposal": "p-old" }))
            .await,
    );
    local.clock.advance(300_000);
    let live = decision_of(
        &local
            .call("gate-approve", json!({ "proposal": "p-live" }))
            .await,
    );
    // A pending decision begun by the mode-`none` HTTP caller (`agent:loopback`) also appears
    // on `/d/` beside stdio decisions (#4672).
    let http = umbel::testkit::mcp::Http::new(&local.host);
    let http_live = decision_of(&umbel::testkit::mcp::command_result(
        &http
            .legacy(
                "tools/call",
                json!({ "name": "gate-approve", "arguments": { "proposal": "p-http-live", "confirm": true } }),
            )
            .await,
    ));
    let declined = decision_of(
        &local
            .call("gate-reject", json!({ "proposal": "p-declined" }))
            .await,
    );
    assert_eq!(decide(&local, &declined, "decline").await.status, 200);
    // `old` expires; `live` and `http_live` do not.
    local.clock.advance(301_000);
    let previews = local.seen.runs("gate-preview");
    let list = local.open("/d/").await;
    assert_eq!(list.status, 200, "{}", list.text);
    assert!(list.headers.get("set-cookie").is_none());
    assert!(list.headers.get("location").is_none());
    assert!(
        list.text
            .contains("Requests waiting for <b>human:ada</b> on this machine"),
        "{}",
        list.text
    );
    for expected in [&live, &http_live] {
        assert!(
            list.text.contains(&format!("href=\"/d/{expected}\"")),
            "{}",
            list.text
        );
        assert!(
            list.text
                .contains(&format!("<td><code>{expected}</code></td>")),
            "{}",
            list.text
        );
    }
    assert!(list.text.contains("<code>gate-approve</code>"));
    for gone in [&old, &declined] {
        assert!(!list.text.contains(gone.as_str()), "{}", list.text);
    }
    assert_eq!(local.seen.runs("gate-preview"), previews);
    // Both links open their decision pages directly.
    for expected in [&live, &http_live] {
        let opened = local.open(&format!("/d/{expected}")).await;
        assert_eq!(opened.status, 200, "{}", opened.text);
    }
    // Only `GET`, with no query, and not for another site's request.
    assert_eq!(local.open("/d/?namespace=corp").await.status, 404);
    let foreign = local
        .page
        .get("/d/", &[("sec-fetch-site", "cross-site")])
        .await;
    assert_eq!(foreign.status, 403);
    let posted = local
        .page
        .send(local.page.request("POST", "/d/", &[], String::new()))
        .await;
    assert_eq!(posted.status, 405);
}
