//! Step B6 integration tests: Gmail API sync, OAuth Desktop app loopback
//! sign-in with PKCE, token refresh error mapping, header-only SPAM/TRASH
//! metadata handling, rate-limit backoff, incremental history sync and expiry,
//! unreturned messages, Gmail threading + `mail-rebuild`, and coexistence with
//! iCloud accounts (the specification's sections 5.3, 5.4, 5.5, 5.7, 6.1, 13,
//! and 14).

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use afd::Clock;
use loam_mail::cli::{Caller, EXIT_FAILED, EXIT_OK, Local, Person, Runner, run};
use loam_mail::derive_metadata::MetadataHeader;
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::provider::gmail::{
    BackoffConfig, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, GmailConnector, GmailCredential,
    GmailEndpoint, OAuthClientConfig, parse_stored_credential, run_loopback_sign_in,
};
use loam_mail::provider::imap::{Credentials, Endpoint, ICLOUD_NAMES, ImapConnector};
use loam_mail::provider::{ProviderError, RouterConnector};
use loam_mail::secrets::{InMemory, Secrets, account_key};
use loam_mail::sync::{Options, sync_account};
use serde_json::{Value, json};
use support::gmail::{
    ApiFault, CLIENT_ID, CLIENT_SECRET, GmailServer, REFRESH_TOKEN, TokenFault, USER_EMAIL,
};
use support::imap::{
    PASSWORD as IMAP_PASSWORD, Server as ImapServer, USER as IMAP_USER, message as imap_message,
};

const HOUR: i64 = 60 * 60 * 1000;
const DAY: i64 = 24 * HOUR;

#[derive(Debug)]
struct TestClock(AtomicI64);

impl TestClock {
    fn new(ms: i64) -> Self {
        Self(AtomicI64::new(ms))
    }

    fn advance(&self, ms: i64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

fn raw_message(from: &str, to: &str, subject: &str, message_id: &str, body: &str) -> Vec<u8> {
    format!(
        "From: {from}\r\n\
         To: {to}\r\n\
         Subject: {subject}\r\n\
         Date: Tue, 01 Dec 2026 10:00:00 +0000\r\n\
         Message-ID: <{message_id}>\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         \r\n\
         {body}\r\n"
    )
    .into_bytes()
}

fn default_credential_json() -> String {
    serde_json::to_string(&GmailCredential {
        client_id: CLIENT_ID.to_string(),
        client_secret: CLIENT_SECRET.to_string(),
        refresh_token: REFRESH_TOKEN.to_string(),
        scope: GMAIL_READONLY_SCOPE.to_string(),
    })
    .unwrap()
}

fn fast_backoff() -> BackoffConfig {
    BackoffConfig {
        initial: Duration::from_millis(2),
        ceiling: Duration::from_millis(8),
        max_total: Duration::from_millis(25),
    }
}

struct GmailFixture {
    _dir: tempfile::TempDir,
    home: Home,
    server: GmailServer,
    _secrets: Arc<InMemory>,
    engine: Arc<Engine>,
    clock: TestClock,
}

impl GmailFixture {
    fn new() -> Self {
        Self::with_options(
            Options {
                backoff: Duration::ZERO,
                ..Options::default()
            },
            fast_backoff(),
        )
    }

    fn with_options(sync_options: Options, backoff: BackoffConfig) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = Home::at(dir.path().join("data"));
        let server = GmailServer::start();
        let secrets = Arc::new(InMemory::default());
        secrets
            .set(
                &account_key("gmail", USER_EMAIL),
                &default_credential_json(),
            )
            .unwrap();
        let keychain = Arc::clone(&secrets);
        let gmail = GmailConnector::new(GmailEndpoint::loopback(server.address), move |account| {
            match keychain.get(&account_key(&account.provider, &account.address)) {
                Ok(Some(raw)) => parse_stored_credential(&raw),
                Ok(None) => Err(ProviderError::NoCredential),
                Err(_) => Err(ProviderError::Keychain),
            }
        })
        .with_backoff(backoff);
        let router = RouterConnector::new().with("gmail", Arc::new(gmail));
        let engine = Arc::new(
            Engine::new(Some(home.clone()))
                .with_connector(Arc::new(router))
                .with_secrets(Arc::clone(&secrets) as Arc<dyn Secrets>)
                .with_sync_options(sync_options),
        );
        engine
            .with_store(|store| {
                store.add_account("gmail", USER_EMAIL, 1_000)?;
                Ok(())
            })
            .unwrap();
        Self {
            _dir: dir,
            home,
            server,
            _secrets: secrets,
            engine,
            clock: TestClock::new(1_000 * HOUR),
        }
    }

    fn call(&self, command: &str, input: Value) -> afd::CommandResult<Value> {
        let registry = loam_mail::registry(&self.engine).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(Local(&registry).run(command, input, true, None))
    }

    fn sync_with(&self, options: Options) -> loam_mail::sync::AccountReport {
        let account = self
            .engine
            .with_store(|store| store.accounts())
            .unwrap()
            .remove(0);
        let connector = Arc::clone(self.engine.connector().unwrap());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(sync_account(
            &self.engine,
            connector.as_ref(),
            &account,
            &options,
            &self.clock,
            &|_| {},
        ))
        .unwrap()
    }

    fn sync_pass(&self) -> Result<loam_mail::sync::AccountReport, loam_mail::sync::SyncError> {
        let account = self
            .engine
            .with_store(|store| store.accounts())
            .unwrap()
            .remove(0);
        let connector = Arc::clone(self.engine.connector().unwrap());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(sync_account(
            &self.engine,
            connector.as_ref(),
            &account,
            self.engine.sync_options(),
            &self.clock,
            &|_| {},
        ))
    }
}

async fn send_http_get(url_str: &str) -> (u16, String) {
    let url = url::Url::parse(url_str).unwrap();
    let host = url.host_str().unwrap();
    let port = url.port().unwrap();
    let addr: std::net::SocketAddr = format!("{host}:{port}").parse().unwrap();
    let target = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .unwrap();
    tokio::spawn(conn);
    let req = hyper::Request::get(target)
        .header(hyper::header::HOST, format!("{host}:{port}"))
        .header(hyper::header::CONNECTION, "close")
        .body(http_body_util::Full::new(hyper::body::Bytes::new()))
        .unwrap();
    let resp = sender.send_request(req).await.unwrap();
    let status = resp.status().as_u16();
    let body = http_body_util::BodyExt::collect(resp.into_body())
        .await
        .unwrap()
        .to_bytes();
    (status, String::from_utf8_lossy(&body).into_owned())
}

#[test]
fn oauth_loopback_sign_in_with_pkce_stores_refresh_token_and_rejects_bad_state() {
    let server = GmailServer::start();
    let client = OAuthClientConfig::for_loopback_test(server.address, CLIENT_ID, CLIENT_SECRET);
    let endpoint = GmailEndpoint::loopback(server.address);
    let world = Arc::clone(&server.world);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let cred = rt
        .block_on(run_loopback_sign_in(
            &endpoint,
            &client,
            Some(USER_EMAIL),
            Duration::from_secs(10),
            move |auth_url| {
                assert!(auth_url.contains("code_challenge_method=S256"));
                assert!(auth_url.contains("access_type=offline"));
                assert!(auth_url.contains("prompt=consent"));
                assert!(!auth_url.contains(CLIENT_SECRET));
                let parsed = url::Url::parse(auth_url).unwrap();
                let params: std::collections::HashMap<String, String> =
                    parsed.query_pairs().into_owned().collect();
                assert_eq!(
                    params.get("scope").map(String::as_str),
                    Some(GMAIL_MODIFY_SCOPE)
                );
                let redirect_uri = params.get("redirect_uri").unwrap().clone();
                let state = params.get("state").unwrap().clone();
                let challenge = params.get("code_challenge").unwrap().clone();
                world.lock().unwrap().register_auth_code(
                    "auth-code-42",
                    &challenge,
                    &redirect_uri,
                    GMAIL_MODIFY_SCOPE,
                    "1//fresh-pkce-refresh-token",
                );
                tokio::spawn(async move {
                    // First send a mismatched state: must be refused with 400
                    // without completing the flow.
                    let (bad_status, _) =
                        send_http_get(&format!("{redirect_uri}/?state=wrong-state&code=x")).await;
                    assert_eq!(bad_status, 400);
                    // Now send the real callback.
                    let (ok_status, ok_body) =
                        send_http_get(&format!("{redirect_uri}/?state={state}&code=auth-code-42"))
                            .await;
                    assert_eq!(ok_status, 200);
                    assert!(ok_body.contains("Signed in"));
                });
            },
        ))
        .unwrap();

    assert_eq!(cred.refresh_token, "1//fresh-pkce-refresh-token");
    assert_eq!(cred.scope, GMAIL_MODIFY_SCOPE);
    assert!(cred.may_change());

    // A grant with a scope not asked for, or with no refresh_token, must
    // be refused as SignIn; one of read access alone, as ReadOnly, whose
    // suggestion is to sign in again allowing changes (step D2, #4235).
    for (fault, refused) in [
        (TokenFault::NoRefreshToken, ProviderError::SignIn),
        (
            TokenFault::WrongScope(GMAIL_READONLY_SCOPE.to_string()),
            ProviderError::ReadOnly,
        ),
        (
            TokenFault::WrongScope(format!(
                "{GMAIL_MODIFY_SCOPE} https://www.googleapis.com/auth/gmail.send"
            )),
            ProviderError::SignIn,
        ),
        (TokenFault::WrongScope(String::new()), ProviderError::SignIn),
    ] {
        server.world().token_faults.push_back(fault);
        let world2 = Arc::clone(&server.world);
        let res = rt.block_on(run_loopback_sign_in(
            &endpoint,
            &client,
            Some(USER_EMAIL),
            Duration::from_secs(5),
            move |auth_url| {
                let parsed = url::Url::parse(auth_url).unwrap();
                let params: std::collections::HashMap<String, String> =
                    parsed.query_pairs().into_owned().collect();
                let redirect_uri = params.get("redirect_uri").unwrap().clone();
                let state = params.get("state").unwrap().clone();
                let challenge = params.get("code_challenge").unwrap().clone();
                world2.lock().unwrap().register_auth_code(
                    "code-bad",
                    &challenge,
                    &redirect_uri,
                    GMAIL_READONLY_SCOPE,
                    "1//unused",
                );
                tokio::spawn(async move {
                    let _ = send_http_get(&format!("{redirect_uri}/?state={state}&code=code-bad"))
                        .await;
                });
            },
        ));
        assert_eq!(res, Err(refused));
    }

    // Google may name `gmail.readonly` beside `gmail.modify` when the person
    // granted it to the client before: the sign-in may still change mail.
    server
        .world()
        .token_faults
        .push_back(TokenFault::WrongScope(format!(
            "{GMAIL_READONLY_SCOPE} {GMAIL_MODIFY_SCOPE}"
        )));
    let world3 = Arc::clone(&server.world);
    let both = rt
        .block_on(run_loopback_sign_in(
            &endpoint,
            &client,
            Some(USER_EMAIL),
            Duration::from_secs(5),
            move |auth_url| {
                let parsed = url::Url::parse(auth_url).unwrap();
                let params: std::collections::HashMap<String, String> =
                    parsed.query_pairs().into_owned().collect();
                let redirect_uri = params.get("redirect_uri").unwrap().clone();
                let state = params.get("state").unwrap().clone();
                let challenge = params.get("code_challenge").unwrap().clone();
                world3.lock().unwrap().register_auth_code(
                    "code-both",
                    &challenge,
                    &redirect_uri,
                    GMAIL_MODIFY_SCOPE,
                    "1//both",
                );
                tokio::spawn(async move {
                    let _ = send_http_get(&format!("{redirect_uri}/?state={state}&code=code-both"))
                        .await;
                });
            },
        ))
        .unwrap();
    assert_eq!(both.scope, GMAIL_MODIFY_SCOPE);
}

#[test]
fn token_refresh_error_mapping_and_secret_redaction_follow_section_5_5() {
    let fixture = GmailFixture::new();
    let cases: &[(TokenFault, &str)] = &[
        (TokenFault::InvalidGrant, "SIGN_IN_REQUIRED"),
        (TokenFault::InvalidClient, "SIGN_IN_REQUIRED"),
        (TokenFault::UnauthorizedClient, "SIGN_IN_REQUIRED"),
        (TokenFault::RateLimit429, "PROVIDER_LIMIT"),
        (TokenFault::ServerError(503), "PROVIDER_UNAVAILABLE"),
        (TokenFault::MalformedJson, "PROVIDER_UNAVAILABLE"),
        (TokenFault::HtmlErrorPage(400), "PROVIDER_UNAVAILABLE"),
        (TokenFault::HtmlErrorPage(502), "PROVIDER_UNAVAILABLE"),
    ];

    for (fault, expected_code) in cases {
        // Push enough faults so retries don't mask the error on retryable cases.
        for _ in 0..8 {
            fixture.server.world().token_faults.push_back(fault.clone());
        }
        let result = fixture.call("mail-sync", json!({}));
        fixture.server.world().token_faults.clear();
        assert!(!result.success, "fault={fault:?} must fail");
        let err = result.error.as_ref().unwrap();
        assert_eq!(err.code, *expected_code, "fault={fault:?} got {err:?}");
        assert!(err.suggestion.is_some());
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains(CLIENT_SECRET));
        assert!(!serialized.contains(REFRESH_TOKEN));
        assert!(!serialized.contains("ya29."));
    }

    // Verify journal.jsonl exists, recorded the mail-sync calls, and contains no secrets.
    let journal_path = loam_mail::journal::path(&fixture.home);
    assert!(
        journal_path.exists(),
        "journal file must exist at {}",
        journal_path.display()
    );
    let journal = std::fs::read_to_string(&journal_path).unwrap();
    assert!(
        journal.contains("mail-sync"),
        "expected mail-sync entry in journal: {journal}"
    );
    assert!(!journal.contains(CLIENT_SECRET));
    assert!(!journal.contains(REFRESH_TOKEN));
    assert!(!journal.contains("ya29."));

    // Verify GmailWorld and PendingAuthCode Debug implementations redact secrets.
    {
        let mut world = fixture.server.world();
        world.register_auth_code(
            "secret-auth-code-xyz",
            "secret-challenge-xyz",
            "http://127.0.0.1:9999",
            "https://www.googleapis.com/auth/gmail.readonly",
            REFRESH_TOKEN,
        );
        let world_dbg = format!("{:?}", *world);
        let code_dbg = format!(
            "{:?}",
            world.auth_codes.get("secret-auth-code-xyz").unwrap()
        );
        for s in [&world_dbg, &code_dbg] {
            assert!(!s.contains(CLIENT_SECRET), "leaked client_secret: {s}");
            assert!(!s.contains(REFRESH_TOKEN), "leaked refresh_token: {s}");
            assert!(!s.contains("secret-auth-code-xyz"), "leaked auth code: {s}");
            assert!(!s.contains("ya29."), "leaked access token: {s}");
        }
    }
}

#[test]
fn first_sync_maps_labels_prioritizes_inbox_and_sent_paginates_and_fetches_large_messages_whole() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_user_label("Label_Work", "Work");
        world.list_page_size = Some(2);
        // Three inbox messages, including one over 1 MiB (M20 applies to IMAP alone).
        world.add_message(
            "m1",
            "t1",
            &["INBOX", "UNREAD"],
            1_700_000_001_000,
            raw_message(
                "alice@example.com",
                USER_EMAIL,
                "First",
                "m1@example.com",
                "body one",
            ),
        );
        world.add_message(
            "m2",
            "t2",
            &["INBOX", "Label_Work"],
            1_700_000_002_000,
            raw_message(
                "bob@example.com",
                USER_EMAIL,
                "Shared label",
                "m2@example.com",
                "body two",
            ),
        );
        let big_body = "x".repeat(1_200_000);
        world.add_message(
            "m3",
            "t3",
            &["INBOX"],
            1_700_000_003_000,
            raw_message(
                "carol@example.com",
                USER_EMAIL,
                "Large Gmail",
                "m3@example.com",
                &big_body,
            ),
        );
        world.add_message(
            "m4",
            "t4",
            &["SENT"],
            1_700_000_004_000,
            raw_message(
                USER_EMAIL,
                "alice@example.com",
                "Sent note",
                "m4@example.com",
                "sent body",
            ),
        );
    }

    let report = fixture.sync_pass().unwrap();
    // Inbox and Sent go first (section 5.3).
    assert_eq!(report.mailboxes[0].role, "inbox");
    assert_eq!(report.mailboxes[1].role, "sent");

    // Every Gmail API request was read-only GET.
    let log = fixture.server.take_log();
    for req in &log {
        if req.path.starts_with("/gmail/") {
            assert_eq!(
                req.method, "GET",
                "Gmail Phase B must be read-only: {req:?}"
            );
        }
    }
    // Pagination was exercised (pageToken appeared in messages.list queries).
    assert!(
        log.iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages" && r.query.contains("pageToken=")),
        "expected paginated messages.list"
    );

    // mail-status reports synced for every mailbox and account.
    let status = fixture.call("mail-status", json!({}));
    assert!(status.success, "{status:?}");
    let acct = &status.data.as_ref().unwrap()["accounts"][0];
    assert_eq!(acct["provider"], "gmail");
    assert_eq!(acct["synced"], true, "status={acct}");

    // Multi-label message m2 is ONE message with TWO observations (INBOX + Work).
    let (msg_count, obs_count) = fixture
        .engine
        .with_store(|store| {
            let inbox = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "INBOX")
                .unwrap();
            let work = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "Label_Work")
                .unwrap();
            let inbox_threads = store.list_threads(inbox.id, None, 100)?;
            let work_threads = store.list_threads(work.id, None, 100)?;
            let m2_thread = work_threads[0].thread;
            let m2_msgs = store.thread_messages(m2_thread, None, 10)?;
            let shown = store.where_shown(m2_msgs[0].message)?;
            Ok((inbox_threads.len(), shown.len()))
        })
        .unwrap();
    assert_eq!(msg_count, 3);
    assert_eq!(
        obs_count, 3,
        "m2 must have one observation per label (INBOX + Work + All Mail)"
    );

    // Multi-label m2 must have been fetched with `format=raw` only once across
    // INBOX, Work, and All Mail (subsequent labels use `format=minimal`).
    let m2_raw_fetches = log
        .iter()
        .filter(|req| req.path.ends_with("/messages/m2") && req.query.contains("format=raw"))
        .count();
    assert_eq!(
        m2_raw_fetches, 1,
        "multi-label m2 should download format=raw only once"
    );

    // Large >1 MiB Gmail message m3 is held whole (not in parts).
    let search = fixture.call("mail-search", json!({ "query": "Large Gmail" }));
    assert!(search.success, "{search:?}");
    let m3_id = search.data.as_ref().unwrap()["hits"][0]["message"]
        .as_i64()
        .unwrap();
    let opened = fixture.call(
        "mail-message-open",
        json!({ "message": m3_id, "fetch": false }),
    );
    assert!(opened.success, "{opened:?}");
    assert_eq!(opened.data.as_ref().unwrap()["heldWhole"], true);
    assert_eq!(opened.data.as_ref().unwrap()["heldInParts"], false);
}

#[test]
fn header_only_spam_and_trash_use_metadata_evidence_and_upgrade_on_open_or_regular_label() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        // Pure SPAM message with rich §6.1 headers in metadata form.
        world.add_message(
            "spam1",
            "t_spam1",
            &["SPAM", "UNREAD"],
            1_700_000_010_000,
            raw_message(
                "promo@spammer.example",
                USER_EMAIL,
                "Big Prize",
                "spam1@spammer.example",
                "Secret spam body text",
            ),
        );
        world.set_metadata_headers(
            "spam1",
            vec![
                MetadataHeader {
                    name: "Received".to_string(),
                    value: "by mx.google.com with SMTP; Tue, 01 Dec 2026 10:00:00 +0000"
                        .to_string(),
                },
                MetadataHeader {
                    name: "Authentication-Results".to_string(),
                    value: "mx.google.com; spf=pass; dkim=pass; dmarc=pass".to_string(),
                },
                MetadataHeader {
                    name: "From".to_string(),
                    value: "Promo <promo@spammer.example>".to_string(),
                },
                MetadataHeader {
                    name: "Reply-To".to_string(),
                    value: "reply@other.example".to_string(),
                },
                MetadataHeader {
                    name: "To".to_string(),
                    value: USER_EMAIL.to_string(),
                },
                MetadataHeader {
                    name: "Subject".to_string(),
                    value: "Big Prize".to_string(),
                },
                MetadataHeader {
                    name: "List-Id".to_string(),
                    value: "<deals.spammer.example>".to_string(),
                },
                MetadataHeader {
                    name: "List-Unsubscribe".to_string(),
                    value: "<https://spammer.example/unsub>".to_string(),
                },
                MetadataHeader {
                    name: "List-Unsubscribe-Post".to_string(),
                    value: "List-Unsubscribe=One-Click".to_string(),
                },
            ],
        );

        // Large (>1 MiB) TRASH message: metadata-only during sync, fetched whole on open.
        let large_trash = "T".repeat(1_100_000);
        world.add_message(
            "trash1",
            "t_trash1",
            &["TRASH"],
            1_700_000_011_000,
            raw_message(
                "old@example.com",
                USER_EMAIL,
                "Large Trash Item",
                "trash1@example.com",
                &large_trash,
            ),
        );

        // Dual-labeled SPAM + INBOX message: must be held whole per §5.5.
        world.add_message(
            "dual1",
            "t_dual1",
            &["SPAM", "INBOX"],
            1_700_000_012_000,
            raw_message(
                "dual@example.com",
                USER_EMAIL,
                "Both Inbox And Spam",
                "dual1@example.com",
                "Dual body content",
            ),
        );
    }

    fixture.sync_pass().unwrap();
    let log = fixture.server.take_log();

    // Pure SPAM and TRASH messages were fetched with format=metadata, NOT format=raw.
    assert!(
        log.iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/spam1" && r.query == "format=metadata")
    );
    assert!(
        !log.iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/spam1" && r.query == "format=raw")
    );
    assert!(
        log.iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/trash1" && r.query == "format=metadata")
    );
    assert!(
        !log.iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/trash1" && r.query == "format=raw")
    );

    // SPAM and TRASH reach "synced" in mail-status with bodiesWanted == 0.
    let status = fixture.call("mail-status", json!({}));
    let mailboxes = status.data.as_ref().unwrap()["accounts"][0]["mailboxes"]
        .as_array()
        .unwrap();
    for role in ["junk", "trash"] {
        let mb = mailboxes.iter().find(|m| m["role"] == role).unwrap();
        assert_eq!(mb["state"], "synced", "{role} must be synced: {mb}");
        assert_eq!(mb["bodiesWanted"], 0);
    }

    // Evidence reading (§6.1) works cleanly on metadata-held SPAM message without fetching whole.
    let spam_search = fixture.call("mail-search", json!({ "query": "Big Prize" }));
    let spam_id = spam_search.data.as_ref().unwrap()["hits"][0]["message"]
        .as_i64()
        .unwrap();
    let spam_open = fixture.call(
        "mail-message-open",
        json!({ "message": spam_id, "fetch": false }),
    );
    assert!(spam_open.success, "{spam_open:?}");
    let spam_data = spam_open.data.as_ref().unwrap();
    assert_eq!(spam_data["heldWhole"], false);
    assert_eq!(spam_data["evidence"]["list"], true);
    assert_eq!(spam_data["evidence"]["unsubscribe"], "one-click");
    assert_eq!(spam_data["evidence"]["replyToDiffers"], true);
    assert_eq!(spam_data["evidence"]["authentication"]["spf"], "pass");
    assert_eq!(spam_data["evidence"]["authentication"]["dkim"], "pass");
    assert_eq!(spam_data["evidence"]["authentication"]["dmarc"], "pass");

    // Dual-labeled SPAM+INBOX message is held whole.
    let dual_search = fixture.call("mail-search", json!({ "query": "Both Inbox And Spam" }));
    let dual_id = dual_search.data.as_ref().unwrap()["hits"][0]["message"]
        .as_i64()
        .unwrap();
    let dual_open = fixture.call(
        "mail-message-open",
        json!({ "message": dual_id, "fetch": false }),
    );
    assert_eq!(dual_open.data.as_ref().unwrap()["heldWhole"], true);

    // Opening the >1 MiB TRASH message fetches whole (format=raw) and upgrades it.
    let trash_search = fixture.call("mail-search", json!({ "query": "Large Trash Item" }));
    let trash_id = trash_search.data.as_ref().unwrap()["hits"][0]["message"]
        .as_i64()
        .unwrap();
    let trash_open = fixture.call(
        "mail-message-open",
        json!({ "message": trash_id, "fetch": true }),
    );
    assert!(trash_open.success, "{trash_open:?}");
    assert_eq!(trash_open.data.as_ref().unwrap()["heldWhole"], true);
    assert_eq!(trash_open.data.as_ref().unwrap()["heldInParts"], false);
    let open_log = fixture.server.take_log();
    assert!(
        open_log
            .iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/trash1" && r.query == "format=raw")
    );
}

async fn provider_for_fault(
    fixture: &GmailFixture,
    reason: &'static str,
) -> Box<dyn loam_mail::provider::Provider> {
    let mut credential = parse_stored_credential(&default_credential_json()).unwrap();
    credential.scope = GMAIL_MODIFY_SCOPE.to_string();
    fixture
        ._secrets
        .set(
            &account_key("gmail", USER_EMAIL),
            &serde_json::to_string(&credential).unwrap(),
        )
        .unwrap();
    let account = fixture
        .engine
        .with_store(|store| store.accounts())
        .unwrap()
        .remove(0);
    let provider = fixture
        .engine
        .connector()
        .unwrap()
        .connect(&account)
        .await
        .unwrap();
    // Inject after the profile check, so the next mail request gets the 403.
    fixture
        .server
        .world()
        .api_faults
        .push_back(ApiFault::RateLimit403(reason));
    provider
}

#[tokio::test]
async fn gmail_403_reading_mail_distinguishes_daily_limit_from_refusal() {
    let fixture = GmailFixture::new();
    for (reason, expected) in [
        (
            "forbidden",
            ProviderError::Refused("the Gmail API refused the request"),
        ),
        (
            "dailyLimitExceeded",
            ProviderError::Limit("the Gmail API's daily limit was reached"),
        ),
    ] {
        let mut provider = provider_for_fault(&fixture, reason).await;
        assert_eq!(
            provider.messages(&["m1".into()]).await.unwrap_err(),
            expected
        );
    }
}

#[tokio::test]
async fn gmail_403_changing_flags_reports_daily_limit() {
    let fixture = GmailFixture::new();
    let mut provider = provider_for_fault(&fixture, "dailyLimitExceeded").await;
    assert_eq!(
        provider.set_flags(&["m1".into()], &["\\Seen"], true).await,
        Err(ProviderError::Limit(
            "the Gmail API's daily limit was reached"
        ))
    );
}

#[test]
fn rate_limit_backoff_retries_429_and_403_and_stops_on_sustained_refusals() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_message(
            "m1",
            "t1",
            &["INBOX"],
            1_700_000_020_000,
            raw_message("a@example.com", USER_EMAIL, "Backoff test", "m1@ex", "ok"),
        );
        // Inject transient 429, 403 rateLimitExceeded, 403 userRateLimitExceeded, and 401 refresh.
        world.api_faults.push_back(ApiFault::RateLimit429);
        world
            .api_faults
            .push_back(ApiFault::RateLimit403("rateLimitExceeded"));
        world
            .api_faults
            .push_back(ApiFault::RateLimit403("userRateLimitExceeded"));
        world.api_faults.push_back(ApiFault::Unauthorized401);
    }

    // Transient rate limits and 401 token expiry recover transparently.
    let report = fixture.sync_pass().unwrap();
    let inbox = report.mailboxes.iter().find(|m| m.role == "inbox").unwrap();
    assert_eq!(inbox.added, 1);
    assert_eq!(inbox.error, None);

    // Sustained rate-limit refusals with no request answered end the pass with PROVIDER_UNAVAILABLE.
    fixture.server.world().always_rate_limit = true;
    let res = fixture.call("mail-sync", json!({}));
    assert!(!res.success);
    assert_eq!(res.error.as_ref().unwrap().code, "PROVIDER_UNAVAILABLE");
    assert_eq!(res.error.as_ref().unwrap().retryable, Some(true));
}

#[test]
fn incremental_history_sync_and_history_expiry_fallback() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_message(
            "m1",
            "t1",
            &["INBOX", "UNREAD"],
            1_700_000_030_000,
            raw_message("a@example.com", USER_EMAIL, "Keep and read", "m1@ex", "one"),
        );
        world.add_message(
            "m2",
            "t2",
            &["INBOX", "UNREAD"],
            1_700_000_031_000,
            raw_message("b@example.com", USER_EMAIL, "Will archive", "m2@ex", "two"),
        );
        world.add_message(
            "m3",
            "t3",
            &["INBOX"],
            1_700_000_032_000,
            raw_message("c@example.com", USER_EMAIL, "Will delete", "m3@ex", "three"),
        );
    }

    let first = fixture.sync_pass().unwrap();
    assert!(
        first
            .mailboxes
            .iter()
            .find(|m| m.role == "inbox")
            .unwrap()
            .listed_in_full
    );
    fixture.server.take_log();

    // Mutate: read m1, archive m2 (remove INBOX), delete m3, add m4.
    {
        let mut world = fixture.server.world();
        world.remove_labels("m1", &["UNREAD"]);
        world.remove_labels("m2", &["INBOX"]);
        world.delete_message("m3");
        world.add_message(
            "m4",
            "t4",
            &["INBOX", "UNREAD"],
            1_700_000_033_000,
            raw_message(
                "d@example.com",
                USER_EMAIL,
                "Incremental arrival",
                "m4@ex",
                "four",
            ),
        );
    }

    let second = fixture.sync_pass().unwrap();
    let inbox2 = second.mailboxes.iter().find(|m| m.role == "inbox").unwrap();
    assert!(!inbox2.listed_in_full, "must use history.list");
    assert_eq!(inbox2.added, 1);
    assert_eq!(inbox2.changed, 1);
    assert_eq!(inbox2.removed, 2);

    // Now expire history (404 NOT_FOUND), add m5, remove m1 from INBOX.
    {
        let mut world = fixture.server.world();
        world.expire_history();
        world.remove_labels("m1", &["INBOX"]);
        world.add_message(
            "m5",
            "t5",
            &["INBOX"],
            1_700_000_034_000,
            raw_message("e@example.com", USER_EMAIL, "After expiry", "m5@ex", "five"),
        );
    }
    fixture.server.take_log();

    let third = fixture.sync_pass().unwrap();
    let inbox3 = third.mailboxes.iter().find(|m| m.role == "inbox").unwrap();
    assert!(
        inbox3.listed_in_full,
        "404 history expiry must fall back to full list"
    );
    assert_eq!(inbox3.added, 1);
    assert_eq!(inbox3.removed, 1);
    let log3 = fixture.server.take_log();
    // m4 was already shown, so fallback must NOT re-fetch m4 in format=raw.
    assert!(
        !log3
            .iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/m4" && r.query == "format=raw"),
        "already-shown message m4 must not be re-fetched on history expiry fallback"
    );
    assert!(
        log3.iter()
            .any(|r| r.path == "/gmail/v1/users/me/messages/m5" && r.query == "format=raw")
    );
}

#[test]
fn unreturned_messages_and_resumption_across_batch_boundaries() {
    let fixture = GmailFixture::with_options(
        Options {
            header_batch: 2,
            backoff: Duration::ZERO,
            ..Options::default()
        },
        fast_backoff(),
    );
    {
        let mut world = fixture.server.world();
        for i in 1..=4 {
            world.add_message(
                &format!("m{i}"),
                &format!("t{i}"),
                &["INBOX"],
                1_700_000_040_000 + i * 1_000,
                raw_message(
                    &format!("s{i}@example.com"),
                    USER_EMAIL,
                    &format!("Msg {i}"),
                    &format!("m{i}@ex"),
                    "hello",
                ),
            );
        }
        world.mark_unreturned("m2");
    }

    // 3 passes >1 hour apart mark m2 unreturned so INBOX reaches "synced" (§5.4, §5.7).
    for _ in 0..3 {
        fixture.sync_pass().unwrap();
        fixture.clock.advance(2 * HOUR);
    }
    let status = fixture.call("mail-status", json!({}));
    let inbox = status.data.as_ref().unwrap()["accounts"][0]["mailboxes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "inbox")
        .unwrap();
    assert_eq!(inbox["state"], "synced");
    assert_eq!(inbox["headers"], 3);
    assert_eq!(inbox["unreturned"], 1);

    // After 7 days, m2 starts answering and leaves `unreturned`.
    fixture.server.world().clear_unreturned("m2");
    fixture.clock.advance(8 * DAY);
    let recovered = fixture.sync_pass().unwrap();
    let inbox_rec = recovered
        .mailboxes
        .iter()
        .find(|m| m.role == "inbox")
        .unwrap();
    assert_eq!(inbox_rec.added, 1);

    let status2 = fixture.call("mail-status", json!({}));
    let inbox2 = status2.data.as_ref().unwrap()["accounts"][0]["mailboxes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "inbox")
        .unwrap();
    assert_eq!(inbox2["headers"], 4);
    assert_eq!(inbox2["unreturned"], 0);
}

#[test]
fn gmail_threads_and_rebuild_fidelity_for_raw_and_metadata_messages() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        // Two messages with NO References/In-Reply-To headers but the SAME Gmail threadId.
        world.add_message(
            "m1",
            "gmail-thread-A",
            &["INBOX"],
            1_700_000_050_000,
            raw_message("a@example.com", USER_EMAIL, "Topic A", "m1@ex", "first"),
        );
        world.add_message(
            "m2",
            "gmail-thread-A",
            &["INBOX"],
            1_700_000_051_000,
            raw_message(
                "b@example.com",
                USER_EMAIL,
                "Completely different subject",
                "m2@ex",
                "second",
            ),
        );
        // A third message that references m1 in headers, but Gmail puts it in thread B.
        world.add_message(
            "m3",
            "gmail-thread-B",
            &["INBOX"],
            1_700_000_052_000,
            b"From: c@example.com\r\nTo: owner@gmail.com\r\nSubject: Split\r\nIn-Reply-To: <m1@ex>\r\nMessage-ID: <m3@ex>\r\n\r\nthird\r\n".to_vec(),
        );
        // A metadata-only SPAM message.
        world.add_message(
            "spam1",
            "gmail-thread-S",
            &["SPAM"],
            1_700_000_053_000,
            raw_message(
                "junk@example.com",
                USER_EMAIL,
                "Spam rebuild test",
                "s1@ex",
                "junk body",
            ),
        );
    }

    fixture.sync_pass().unwrap();

    let snapshot = || {
        fixture
            .engine
            .with_store(|store| {
                let mailboxes = store.mailboxes(loam_mail::store::AccountId(1))?;
                let inbox = mailboxes
                    .iter()
                    .find(|m| m.provider_key == "INBOX")
                    .unwrap();
                let spam = mailboxes.iter().find(|m| m.provider_key == "SPAM").unwrap();
                let inbox_threads = store.list_threads(inbox.id, None, 100)?;
                let spam_threads = store.list_threads(spam.id, None, 100)?;
                Ok((inbox_threads, spam_threads))
            })
            .unwrap()
    };

    let (before_inbox, before_spam) = snapshot();
    // m1 + m2 share gmail-thread-A (2 messages); m3 is in gmail-thread-B (1 message).
    assert_eq!(before_inbox.len(), 2);
    let mut counts: Vec<u64> = before_inbox.iter().map(|t| t.messages).collect();
    counts.sort();
    assert_eq!(counts, vec![1, 2]);
    assert_eq!(before_spam.len(), 1);
    assert_eq!(before_spam[0].subject, "Spam rebuild test");

    // Run mail-rebuild and verify exact fidelity.
    let rebuilt = fixture.call("mail-rebuild", json!({}));
    assert!(rebuilt.success, "{rebuilt:?}");
    let (after_inbox, after_spam) = snapshot();
    assert_eq!(before_inbox, after_inbox);
    assert_eq!(before_spam, after_spam);
}

struct ScriptedPerson {
    approve: bool,
    password: String,
    gmail_cred: Option<String>,
}

impl Person for ScriptedPerson {
    fn confirm(&mut self, _question: &str) -> std::io::Result<bool> {
        Ok(self.approve)
    }

    fn secret(&mut self, _prompt: &str) -> std::io::Result<String> {
        Ok(self.password.clone())
    }

    fn gmail_sign_in(&mut self, _address: &str) -> std::io::Result<Option<String>> {
        Ok(self.gmail_cred.clone())
    }
}

#[test]
fn gmail_coexists_with_icloud_across_account_sync_read_search_and_remove() {
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let imap_server = ImapServer::start(true, true);
    {
        let mut w = imap_server.world();
        w.mailbox("INBOX", &[]);
        w.add(
            "INBOX",
            imap_message(1, "iCloud Hello", None, "from icloud"),
            &[],
        );
    }
    let gmail_server = GmailServer::start();
    {
        let mut w = gmail_server.world();
        w.add_message(
            "gm1",
            "gt1",
            &["INBOX", "UNREAD"],
            1_700_000_060_000,
            raw_message(
                "friend@example.com",
                USER_EMAIL,
                "Gmail Hello",
                "gm1@ex",
                "from gmail",
            ),
        );
    }

    let secrets = Arc::new(InMemory::default());
    let k1 = Arc::clone(&secrets);
    let icloud = ImapConnector::new(
        Endpoint {
            host: "127.0.0.1".to_string(),
            port: imap_server.address.port(),
            tls: false,
        },
        ICLOUD_NAMES,
        move |account| match k1.get(&account_key(&account.provider, &account.address)) {
            Ok(Some(password)) => Ok(Credentials {
                user: account.address.clone(),
                password,
            }),
            Ok(None) => Err(ProviderError::NoCredential),
            Err(_) => Err(ProviderError::Keychain),
        },
    );
    let k2 = Arc::clone(&secrets);
    let gmail = GmailConnector::new(
        GmailEndpoint::loopback(gmail_server.address),
        move |account| match k2.get(&account_key(&account.provider, &account.address)) {
            Ok(Some(raw)) => parse_stored_credential(&raw),
            Ok(None) => Err(ProviderError::NoCredential),
            Err(_) => Err(ProviderError::Keychain),
        },
    )
    .with_backoff(fast_backoff());

    let router = RouterConnector::new()
        .with("icloud", Arc::new(icloud))
        .with("gmail", Arc::new(gmail));
    let engine = Arc::new(
        Engine::new(Some(home))
            .with_connector(Arc::new(router))
            .with_secrets(Arc::clone(&secrets) as Arc<dyn Secrets>)
            .with_sync_options(Options {
                backoff: Duration::ZERO,
                ..Options::default()
            }),
    );

    let run_cli = |args: &[&str], person: Option<&mut ScriptedPerson>| {
        let registry = loam_mail::registry(&engine).unwrap();
        let args: Vec<String> = args.iter().map(ToString::to_string).collect();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let caller = match person {
            Some(p) => Caller::Terminal(p),
            None => Caller::Script,
        };
        let code = run(
            &args,
            &registry,
            caller,
            secrets.as_ref(),
            &mut out,
            &mut err,
        )
        .unwrap();
        (
            code,
            String::from_utf8(out).unwrap(),
            String::from_utf8(err).unwrap(),
        )
    };

    // Add iCloud account.
    let mut p_icloud = ScriptedPerson {
        approve: true,
        password: IMAP_PASSWORD.to_string(),
        gmail_cred: None,
    };
    let (code, out, err) = run_cli(
        &[
            "mail-account-add",
            &format!(r#"{{"provider":"icloud","address":"{IMAP_USER}"}}"#),
        ],
        Some(&mut p_icloud),
    );
    assert_eq!(code, EXIT_OK, "{out}{err}");

    // Declining Gmail add does nothing and leaves keychain empty.
    let mut p_decline = ScriptedPerson {
        approve: false,
        password: String::new(),
        gmail_cred: Some(default_credential_json()),
    };
    let (code, _, _) = run_cli(
        &[
            "mail-account-add",
            &format!(r#"{{"provider":"gmail","address":"{USER_EMAIL}"}}"#),
        ],
        Some(&mut p_decline),
    );
    assert_eq!(code, EXIT_FAILED);
    assert_eq!(
        secrets.get(&account_key("gmail", USER_EMAIL)).unwrap(),
        None
    );

    // Add Gmail account.
    let mut p_gmail = ScriptedPerson {
        approve: true,
        password: String::new(),
        gmail_cred: Some(default_credential_json()),
    };
    let (code, out, err) = run_cli(
        &[
            "mail-account-add",
            &format!(r#"{{"provider":"gmail","address":"{USER_EMAIL}"}}"#),
        ],
        Some(&mut p_gmail),
    );
    assert_eq!(code, EXIT_OK, "{out}{err}");
    assert!(!out.contains(CLIENT_SECRET));
    assert!(!out.contains(REFRESH_TOKEN));
    assert!(!err.contains(CLIENT_SECRET));
    assert!(!err.contains(REFRESH_TOKEN));

    // List both accounts and sync both.
    let (code, out, _) = run_cli(&["mail-account-list"], None);
    assert_eq!(code, EXIT_OK);
    let listed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(listed["data"]["accounts"].as_array().unwrap().len(), 2);
    let gmail_id = listed["data"]["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["provider"] == "gmail")
        .unwrap()["account"]
        .as_i64()
        .unwrap();

    let (code, out, err) = run_cli(&["mail-sync"], None);
    assert_eq!(code, EXIT_OK, "{out}{err}");

    // Search finds both accounts' messages.
    let (code, out, _) = run_cli(&["mail-search", r#"{"query":"Hello"}"#], None);
    assert_eq!(code, EXIT_OK);
    let hits: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(hits["data"]["hits"].as_array().unwrap().len(), 2);

    // Remove Gmail account: cleans up its mail and keychain entry; iCloud stays intact.
    let mut p_remove = ScriptedPerson {
        approve: true,
        password: String::new(),
        gmail_cred: None,
    };
    let (code, out, err) = run_cli(
        &[
            "mail-account-remove",
            &format!(r#"{{"account":{gmail_id}}}"#),
        ],
        Some(&mut p_remove),
    );
    assert_eq!(code, EXIT_OK, "{out}{err}");
    assert_eq!(
        secrets.get(&account_key("gmail", USER_EMAIL)).unwrap(),
        None
    );

    let (code, out, _) = run_cli(&["mail-search", r#"{"query":"Hello"}"#], None);
    assert_eq!(code, EXIT_OK);
    let hits_after: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(hits_after["data"]["hits"].as_array().unwrap().len(), 1);
    assert_eq!(
        hits_after["data"]["hits"][0]["content"]["subject"],
        "iCloud Hello"
    );
}

#[test]
fn profile_email_mismatch_rejects_sign_in_and_restores_keychain() {
    let server = GmailServer::start();
    // Server's authenticated Gmail profile belongs to a DIFFERENT address!
    server.world().email = "wrong-person@gmail.com".to_string();

    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("home"));
    let secrets = Arc::new(InMemory::default());
    let key = account_key("gmail", USER_EMAIL);
    secrets.set(&key, "previous-stored-credential").unwrap();

    let secrets_for_gmail = Arc::clone(&secrets);
    let gmail_connector =
        GmailConnector::new(GmailEndpoint::loopback(server.address), move |account| {
            match secrets_for_gmail.get(&account_key(&account.provider, &account.address)) {
                Ok(Some(raw)) => parse_stored_credential(&raw),
                Ok(None) => Err(ProviderError::NoCredential),
                Err(_) => Err(ProviderError::Keychain),
            }
        })
        .with_backoff(fast_backoff());
    let engine = Arc::new(
        Engine::new(Some(home))
            .with_connector(Arc::new(gmail_connector))
            .with_secrets(Arc::clone(&secrets) as Arc<dyn Secrets>),
    );
    let registry = loam_mail::registry(&engine).unwrap();
    let mut person = ScriptedPerson {
        approve: true,
        password: String::new(),
        gmail_cred: Some(default_credential_json()),
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = loam_mail::cli::run(
        &[
            "mail-account-add".to_string(),
            format!(r#"{{"provider":"gmail","address":"{USER_EMAIL}"}}"#),
        ],
        &registry,
        Caller::Terminal(&mut person),
        secrets.as_ref(),
        &mut out,
        &mut err,
    )
    .unwrap();
    assert_ne!(code, EXIT_OK);
    let result: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(result["error"]["code"], "SIGN_IN_REQUIRED");
    // Previous keychain entry MUST be restored on verification failure.
    assert_eq!(
        secrets.get(&key).unwrap().as_deref(),
        Some("previous-stored-credential")
    );
}

#[test]
fn archived_unlabeled_message_syncs_via_all_mail_while_spam_stays_header_only() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        // Archived message with NO labels at all (neither INBOX, SENT, category, nor user label).
        world.add_message(
            "arch1",
            "t_arch1",
            &[],
            1_700_000_001_000,
            raw_message(
                "alice@example.com",
                USER_EMAIL,
                "Archived Unlabeled Note",
                "<arch1@example.com>",
                "Still reachable via All Mail.\r\n",
            ),
        );
        // Pure SPAM message must stay header-only (excluded from All Mail).
        world.add_message(
            "spam_only",
            "t_spam_only",
            &["SPAM"],
            1_700_000_002_000,
            raw_message(
                "spam@bad.example",
                USER_EMAIL,
                "Pure Spam Offer",
                "<spamonly@bad.example>",
                "Spam body should not be downloaded during sync.\r\n",
            ),
        );
    }
    let sync = fixture.call("mail-sync", json!({}));
    assert!(sync.success, "{sync:?}");

    let search = fixture.call("mail-search", json!({ "query": "Archived Unlabeled" }));
    assert!(search.success, "{search:?}");
    let hits = search.data.as_ref().unwrap()["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    let arch_id = hits[0]["message"].as_i64().unwrap();
    let opened = fixture.call(
        "mail-message-open",
        json!({ "message": arch_id, "fetch": false }),
    );
    assert!(opened.success, "{opened:?}");
    assert_eq!(opened.data.as_ref().unwrap()["heldWhole"], true);

    // Pure SPAM message was NOT fetched raw during sync.
    let spam_raw_fetches = fixture
        .server
        .world()
        .log
        .iter()
        .filter(|req| req.path.ends_with("/messages/spam_only") && req.query.contains("format=raw"))
        .count();
    assert_eq!(spam_raw_fetches, 0);
}

#[test]
fn distinct_gmail_spam_ids_with_identical_metadata_do_not_share_message_row() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        // Two distinct Gmail spam messages with IDENTICAL headers and EQUAL byte size,
        // but DIFFERENT bodies!
        world.add_message(
            "spam_a",
            "t_sa",
            &["SPAM"],
            1_700_000_001_000,
            raw_message(
                "spam@example.net",
                USER_EMAIL,
                "Identical Spam Subject",
                "<dup@example.net>",
                "BODY-ALPHA-11111\r\n",
            ),
        );
        world.add_message(
            "spam_b",
            "t_sb",
            &["SPAM"],
            1_700_000_001_000,
            raw_message(
                "spam@example.net",
                USER_EMAIL,
                "Identical Spam Subject",
                "<dup@example.net>",
                "BODY-BRAVO-22222\r\n",
            ),
        );
    }
    let sync = fixture.call("mail-sync", json!({}));
    assert!(sync.success, "{sync:?}");

    let (id_a, id_b) = fixture
        .engine
        .with_store(|store| {
            let spam = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "SPAM")
                .unwrap();
            let threads = store.list_threads(spam.id, None, 10)?;
            assert_eq!(
                threads.len(),
                2,
                "two distinct Gmail spam IDs must produce two distinct message rows"
            );
            let mut ids = Vec::new();
            for t in threads {
                let msgs = store.thread_messages(t.thread, None, 10)?;
                ids.push(msgs[0].message.0);
            }
            Ok((ids[0], ids[1]))
        })
        .unwrap();
    assert_ne!(id_a, id_b);

    // Open the first spam message; the second must remain header-only until opened,
    // and each must show its own distinct body.
    let open_a = fixture.call(
        "mail-message-open",
        json!({ "message": id_a, "fetch": true }),
    );
    assert!(open_a.success, "{open_a:?}");
    let open_b_nofetch = fixture.call(
        "mail-message-open",
        json!({ "message": id_b, "fetch": false }),
    );
    assert!(open_b_nofetch.success, "{open_b_nofetch:?}");
    assert_eq!(open_b_nofetch.data.as_ref().unwrap()["heldWhole"], false);

    let open_b = fixture.call(
        "mail-message-open",
        json!({ "message": id_b, "fetch": true }),
    );
    assert!(open_b.success, "{open_b:?}");
    let text_a = open_a.data.as_ref().unwrap()["content"]["text"]
        .as_str()
        .unwrap()
        .to_string();
    let text_b = open_b.data.as_ref().unwrap()["content"]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(text_a, text_b);
    assert!(
        (text_a.contains("ALPHA") && text_b.contains("BRAVO"))
            || (text_a.contains("BRAVO") && text_b.contains("ALPHA"))
    );
}

#[test]
fn cross_account_shared_message_threads_match_before_and_after_rebuild() {
    let imap = ImapServer::start(true, true);
    let gmail = GmailServer::start();
    let shared_raw = imap_message(
        1,
        "Shared Across Accounts",
        None,
        "Same RFC 5322 bytes in iCloud and Gmail.",
    );
    {
        let mut iw = imap.world();
        iw.user = "alice@icloud.com".to_string();
        iw.password = "app-pass-123".to_string();
        iw.mailbox("INBOX", &[]);
        iw.add("INBOX", shared_raw.clone(), &["\\Seen"]);
    }
    {
        let mut gw = gmail.world();
        gw.add_message(
            "gm1",
            "g_thread_shared",
            &["INBOX"],
            1_700_000_001_000,
            shared_raw,
        );
        gw.add_message(
            "gm2",
            "g_thread_shared",
            &["INBOX"],
            1_700_000_002_000,
            raw_message(
                "sender@example.com",
                USER_EMAIL,
                "Unrelated Subject Same Gmail Thread",
                "<gm2@example.com>",
                "Second message in Gmail threadId.\r\n",
            ),
        );
    }

    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("home"));
    let secrets = Arc::new(InMemory::default());
    secrets
        .set(&account_key("icloud", "alice@icloud.com"), "app-pass-123")
        .unwrap();
    secrets
        .set(
            &account_key("gmail", USER_EMAIL),
            &default_credential_json(),
        )
        .unwrap();

    let s_imap = Arc::clone(&secrets);
    let icloud_conn = ImapConnector::new(
        Endpoint {
            host: "127.0.0.1".to_string(),
            port: imap.address.port(),
            tls: false,
        },
        ICLOUD_NAMES,
        move |account| match s_imap.get(&account_key(&account.provider, &account.address)) {
            Ok(Some(password)) => Ok(Credentials {
                user: account.address.clone(),
                password,
            }),
            Ok(None) => Err(ProviderError::NoCredential),
            Err(_) => Err(ProviderError::Keychain),
        },
    );
    let s_gmail = Arc::clone(&secrets);
    let gmail_conn =
        GmailConnector::new(
            GmailEndpoint::loopback(gmail.address),
            move |account| match s_gmail.get(&account_key(&account.provider, &account.address)) {
                Ok(Some(raw)) => parse_stored_credential(&raw),
                Ok(None) => Err(ProviderError::NoCredential),
                Err(_) => Err(ProviderError::Keychain),
            },
        )
        .with_backoff(fast_backoff());
    let router = RouterConnector::new()
        .with("icloud", Arc::new(icloud_conn))
        .with("gmail", Arc::new(gmail_conn));
    let engine = Arc::new(
        Engine::new(Some(home))
            .with_connector(Arc::new(router))
            .with_secrets(Arc::clone(&secrets) as Arc<dyn Secrets>),
    );
    engine
        .with_store(|store| {
            store.add_account("icloud", "alice@icloud.com", 1)?;
            store.add_account("gmail", USER_EMAIL, 2)?;
            Ok(())
        })
        .unwrap();
    let registry = loam_mail::registry(&engine).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let sync = rt.block_on(registry.execute("mail-sync", json!({}), None));
    assert!(sync.success, "{sync:?}");

    let gmail_thread_counts = |engine: &Engine| -> Vec<usize> {
        engine
            .with_store(|store| {
                let gmail_acc = store
                    .accounts()?
                    .into_iter()
                    .find(|a| a.provider == "gmail")
                    .unwrap();
                let inbox = store
                    .mailboxes(gmail_acc.id)?
                    .into_iter()
                    .find(|m| m.provider_key == "INBOX")
                    .unwrap();
                let threads = store.list_threads(inbox.id, None, 20)?;
                let mut sizes = Vec::new();
                for t in threads {
                    sizes.push(store.thread_messages(t.thread, None, 20)?.len());
                }
                sizes.sort();
                Ok(sizes)
            })
            .unwrap()
    };

    let before = gmail_thread_counts(&engine);
    assert_eq!(before, vec![2], "gm1 and gm2 must share one Gmail thread");
    let rebuild = rt.block_on(registry.execute("mail-rebuild", json!({}), None));
    assert!(rebuild.success, "{rebuild:?}");
    let after = gmail_thread_counts(&engine);
    assert_eq!(
        before, after,
        "live Gmail threading must match mail-rebuild"
    );
}

#[test]
fn gmail_raw_whole_conflict_sets_aside_without_overwriting() {
    let fixture = GmailFixture::new();
    let original_raw = raw_message(
        "alice@example.com",
        USER_EMAIL,
        "Conflict Test",
        "<conflict@example.com>",
        "Original body bytes.\r\n",
    );
    let mutated_raw = raw_message(
        "alice@example.com",
        USER_EMAIL,
        "Conflict Test",
        "<conflict@example.com>",
        "DIFFERENT body bytes that conflict.\r\n",
    );
    {
        let mut world = fixture.server.world();
        world.add_user_label("Label_Work", "Work");
        world.add_message(
            "mc1",
            "tc1",
            &["INBOX"],
            1_700_000_001_000,
            original_raw.clone(),
        );
    }
    let sync1 = fixture.call("mail-sync", json!({}));
    assert!(sync1.success, "{sync1:?}");

    // Directly test Store::record_headers returning Conflict when a Gmail raw
    // batch tries to store different `whole` bytes for an already-held message.
    let err = fixture.engine.with_store(|store| {
        let work = store
            .mailboxes(loam_mail::store::AccountId(1))?
            .into_iter()
            .find(|m| m.provider_key == "Label_Work")
            .unwrap();
        store.record_headers(
            work.id,
            &work.validity,
            &[loam_mail::store::HeaderSeen {
                provider_id: "mc1".to_string(),
                provider_thread: Some("tc1".to_string()),
                reported_size: u64::try_from(mutated_raw.len()).unwrap(),
                internal_date: Some(1_700_000_001_000),
                flags: vec!["\\Seen".to_string()],
                header_block: loam_mail::derive_metadata::extract_header_block(&mutated_raw)
                    .to_vec(),
                metadata_only: false,
                whole: Some(mutated_raw),
            }],
            2_000,
        )
    });
    assert!(
        matches!(err, Err(loam_mail::store::StoreError::Conflict)),
        "expected StoreError::Conflict, got {err:?}"
    );
}

#[test]
fn history_edge_cases_removal_flag_cycle_and_unreturned_retry() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_user_label("Label_Work", "Work");
        // m1: will be removed from INBOX then starred (must stay removed from INBOX).
        world.add_message(
            "m1",
            "t1",
            &["INBOX", "UNREAD"],
            1_700_000_001_000,
            raw_message(
                "a@example.com",
                USER_EMAIL,
                "Msg 1",
                "<m1@example.com>",
                "Body 1\r\n",
            ),
        );
        // m2: will be removed from INBOX, marked read (UNREAD removed), and re-added to INBOX.
        world.add_message(
            "m2",
            "t2",
            &["INBOX", "UNREAD"],
            1_700_000_002_000,
            raw_message(
                "b@example.com",
                USER_EMAIL,
                "Msg 2",
                "<m2@example.com>",
                "Body 2\r\n",
            ),
        );
        // m3: unreturned on first pass in INBOX, then removed from INBOX (still in Work).
        world.add_message(
            "m3",
            "t3",
            &["INBOX", "Label_Work"],
            1_700_000_003_000,
            raw_message(
                "c@example.com",
                USER_EMAIL,
                "Msg 3",
                "<m3@example.com>",
                "Body 3\r\n",
            ),
        );
        world.unreturned.insert("m3".to_string());
    }
    let sync1 = fixture.call("mail-sync", json!({}));
    assert!(sync1.success, "{sync1:?}");

    // Apply all three tricky history sequences before pass 2.
    {
        let mut world = fixture.server.world();
        // (a) Remove INBOX from m1, then add STARRED to m1.
        world.remove_labels("m1", &["INBOX"]);
        world.add_labels("m1", &["STARRED"]);
        // (b) Remove INBOX from m2, mark read (remove UNREAD), re-add INBOX.
        world.remove_labels("m2", &["INBOX"]);
        world.remove_labels("m2", &["UNREAD"]);
        world.add_labels("m2", &["INBOX"]);
        // (c) Make m3 returnable again, but remove INBOX (leaving Label_Work).
        world.unreturned.remove("m3");
        world.remove_labels("m3", &["INBOX"]);
    }

    // Advance clock past TRY_SPACING_MS so unreturned retry would be due if not excluded.
    fixture.clock.advance(2 * HOUR);
    let report = fixture.sync_with(Options::default());
    assert!(report.mailboxes.iter().all(|m| m.error.is_none()));

    fixture
        .engine
        .with_store(|store| {
            let inbox = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "INBOX")
                .unwrap();
            let shown = store.shown_ids(inbox.id, &inbox.validity)?;
            assert!(!shown.contains("m1"), "m1 must stay removed from INBOX");
            assert!(shown.contains("m2"), "m2 must remain in INBOX");
            assert!(
                !shown.contains("m3"),
                "m3 left INBOX before retry and must NOT be re-recorded in INBOX"
            );
            // m2's read flag (`\Seen`) must have updated despite cycling out of and back into INBOX.
            let threads = store.list_threads(inbox.id, None, 10)?;
            assert_eq!(threads.len(), 1);
            assert_eq!(threads[0].unread, 0, "m2 must now be marked read (\\Seen)");
            Ok(())
        })
        .unwrap();
}

#[test]
fn pagination_loop_returns_error_and_preserves_state() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_message(
            "m1",
            "t1",
            &["INBOX"],
            1_700_000_001_000,
            raw_message(
                "a@example.com",
                USER_EMAIL,
                "Stable Msg",
                "<m1@example.com>",
                "Body\r\n",
            ),
        );
    }
    let sync1 = fixture.call("mail-sync", json!({}));
    assert!(sync1.success, "{sync1:?}");

    // Force a repeating nextPageToken on history.list -> must error and preserve prior cursor/observations.
    fixture.server.world().force_next_page_token = Some("stuck-token".to_string());
    let sync2 = fixture.call("mail-sync", json!({}));
    assert!(!sync2.success, "repeating pagination token must fail sync");
    fixture.server.world().force_next_page_token = None;

    fixture
        .engine
        .with_store(|store| {
            let inbox = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "INBOX")
                .unwrap();
            let shown = store.shown_ids(inbox.id, &inbox.validity)?;
            assert!(
                shown.contains("m1"),
                "existing observation must be preserved"
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn damaged_metadata_and_upgraded_header_blobs_repair_cleanly() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_message(
            "spam_meta",
            "t_sm",
            &["SPAM"],
            1_700_000_001_000,
            raw_message(
                "spam1@bad.example",
                USER_EMAIL,
                "Metadata Repair Subject",
                "<sm@bad.example>",
                "Body 1\r\n",
            ),
        );
        world.add_message(
            "spam_upgraded",
            "t_su",
            &["SPAM"],
            1_700_000_002_000,
            raw_message(
                "spam2@bad.example",
                USER_EMAIL,
                "Upgraded Header Repair Subject",
                "<su@bad.example>",
                "Body 2\r\n",
            ),
        );
    }
    let sync1 = fixture.call("mail-sync", json!({}));
    assert!(sync1.success, "{sync1:?}");

    let (meta_msg_id, upgraded_msg_id) = fixture
        .engine
        .with_store(|store| {
            let spam = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "SPAM")
                .unwrap();
            let mut m_meta = None;
            let mut m_up = None;
            for t in store.list_threads(spam.id, None, 10)? {
                let msgs = store.thread_messages(t.thread, None, 10)?;
                if t.subject.contains("Metadata Repair") {
                    m_meta = Some(msgs[0].message);
                } else {
                    m_up = Some(msgs[0].message);
                }
            }
            Ok((m_meta.unwrap(), m_up.unwrap()))
        })
        .unwrap();

    // Upgrade `spam_upgraded` by opening it so it holds `part = 'header'` and `part = 'whole'`.
    let open = fixture.call(
        "mail-message-open",
        json!({ "message": upgraded_msg_id.0, "fetch": true }),
    );
    assert!(open.success, "{open:?}");

    // Queue `metadata` (spam_meta) and `header` + `whole` (spam_upgraded) for repair
    // after removing all blob files on disk.
    fixture
        .engine
        .with_store(|store| {
            store.note_damaged(meta_msg_id, "metadata", 1_000)?;
            store.note_damaged(upgraded_msg_id, "header", 1_000)?;
            store.note_damaged(upgraded_msg_id, "whole", 1_000)?;
            let spam = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "SPAM")
                .unwrap();
            let wanted = store.refetch_wanted(spam.id, &spam.validity)?;
            assert_eq!(
                wanted.len(),
                3,
                "metadata, header, and whole must be queued"
            );
            Ok(())
        })
        .unwrap();

    // Remove the blob directory contents to simulate missing blobs on disk.
    let blobs_dir = fixture.home.blobs();
    for entry in std::fs::read_dir(&blobs_dir).unwrap() {
        let entry = entry.unwrap();
        if entry.path().is_dir() {
            for sub in std::fs::read_dir(entry.path()).unwrap() {
                let _ = std::fs::remove_file(sub.unwrap().path());
            }
        }
    }

    // Next sync must repair BOTH `metadata` (via format=metadata) and `header` (via format=raw)!
    let sync2 = fixture.call("mail-sync", json!({}));
    assert!(sync2.success, "{sync2:?}");

    fixture
        .engine
        .with_store(|store| {
            let spam = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "SPAM")
                .unwrap();
            let remaining = store.refetch_wanted(spam.id, &spam.validity)?;
            assert!(
                remaining.is_empty(),
                "both metadata and upgraded header must be repaired; remaining={remaining:?}"
            );
            // Both headers must now read back cleanly from disk.
            let _ = store.read_header_block(meta_msg_id)?;
            let _ = store.read_header_block(upgraded_msg_id)?;
            Ok(())
        })
        .unwrap();
}

#[test]
fn mid_batch_stop_resumes_without_refetching_held_raw_bodies() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        for i in 1..=5 {
            world.add_message(
                &format!("mb{i}"),
                &format!("tb{i}"),
                &["INBOX"],
                1_700_000_000_000 + i * 1_000,
                raw_message(
                    "alice@example.com",
                    USER_EMAIL,
                    &format!("MidBatch {i}"),
                    &format!("<mb{i}@example.com>"),
                    &format!("Body {i}\r\n"),
                ),
            );
        }
    }

    // Stop the pass right after committing the first header batch of 2 messages
    // by cancelling `sync_account` on the first progress line that reports added >= 2.
    let account = fixture
        .engine
        .with_store(|store| Ok(store.accounts()?.remove(0)))
        .unwrap();
    let connector = fixture.engine.connector().unwrap().clone();
    let notify = Arc::new(tokio::sync::Notify::new());
    let trigger = Arc::clone(&notify);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let opts = Options {
        header_batch: 2,
        ..Options::default()
    };
    let stopped = rt.block_on(async {
        let on_progress = move |line: &str| {
            if line.contains("2 added") {
                trigger.notify_one();
            }
        };
        let sync_fut = sync_account(
            &fixture.engine,
            connector.as_ref(),
            &account,
            &opts,
            &fixture.clock,
            &on_progress,
        );
        tokio::select! {
            biased;
            () = notify.notified() => true,
            _ = sync_fut => false,
        }
    });
    assert!(stopped, "first pass must stop mid-sync after first batch");

    let held_after_stop: Vec<String> = fixture
        .engine
        .with_store(|store| {
            let inbox = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "INBOX")
                .unwrap();
            let mut ids: Vec<String> = store
                .shown_ids(inbox.id, &inbox.validity)?
                .into_iter()
                .collect();
            ids.sort();
            Ok(ids)
        })
        .unwrap();
    assert!(
        !held_after_stop.is_empty() && held_after_stop.len() < 5,
        "expected partial commit (1..5), got {held_after_stop:?}"
    );

    // Clear request log and resume to completion.
    fixture.server.world().log.clear();
    let second = fixture.sync_with(Options {
        header_batch: 2,
        ..Options::default()
    });
    assert!(second.mailboxes.iter().all(|m| m.error.is_none()));

    // All 5 messages are now held in INBOX, and NONE of the already-held messages
    // were re-fetched via `format=raw`!
    let held_final = fixture
        .engine
        .with_store(|store| {
            let inbox = store
                .mailboxes(loam_mail::store::AccountId(1))?
                .into_iter()
                .find(|m| m.provider_key == "INBOX")
                .unwrap();
            Ok(store.shown_ids(inbox.id, &inbox.validity)?.len())
        })
        .unwrap();
    assert_eq!(held_final, 5);
    let log = fixture.server.world().log.clone();
    for already in &held_after_stop {
        let refetched = log.iter().any(|req| {
            req.path.ends_with(&format!("/messages/{already}")) && req.query.contains("format=raw")
        });
        assert!(
            !refetched,
            "already-held message {already} must not be re-fetched via format=raw on resume"
        );
    }
}

#[test]
fn rate_limit_backoff_resets_after_401_token_refresh() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_message(
            "m1",
            "t1",
            &["INBOX"],
            1_700_000_001_000,
            raw_message(
                "a@example.com",
                USER_EMAIL,
                "Refresh Reset",
                "<rr@example.com>",
                "Body\r\n",
            ),
        );
        // Push 3 429s before a 401 (14 ms < 25 ms) and 3 429s after it (14 ms < 25 ms).
        // Without the reset on 401 refresh, 6 consecutive 429s hit RateLimitExhausted
        // (2 + 4 + 8 + 8 + 3 = 25 ms, failing on the 6th).
        world.api_faults.push_back(ApiFault::RateLimit429);
        world.api_faults.push_back(ApiFault::RateLimit429);
        world.api_faults.push_back(ApiFault::RateLimit429);
        world.api_faults.push_back(ApiFault::Unauthorized401);
        world.api_faults.push_back(ApiFault::RateLimit429);
        world.api_faults.push_back(ApiFault::RateLimit429);
        world.api_faults.push_back(ApiFault::RateLimit429);
    }
    let sync = fixture.call("mail-sync", json!({}));
    assert!(
        sync.success,
        "sync must succeed when 401 refresh resets rate-limit backoff: {sync:?}"
    );
}

/// Step B7's Gmail run: a first sync reads its messages one request at a
/// time, and opening a connection for each (TCP, TLS, and the system's check
/// of its roots) was most of the engine's work. A pass keeps one connection
/// open; a server that closes each connection is still read to the end.
#[test]
fn a_sync_pass_keeps_one_api_connection_open() {
    for close in [false, true] {
        let fixture = GmailFixture::new();
        {
            let mut world = fixture.server.world();
            world.close_connections = close;
            for n in 0..30 {
                world.add_message(
                    &format!("k{n}"),
                    &format!("kt{n}"),
                    &["INBOX"],
                    1_700_000_000_000 + n,
                    raw_message(
                        "alice@example.com",
                        USER_EMAIL,
                        &format!("Kept {n}"),
                        &format!("k{n}@example.com"),
                        "body",
                    ),
                );
            }
        }
        fixture.sync_pass().unwrap();
        let world = fixture.server.world();
        let api_requests = world
            .log
            .iter()
            .filter(|request| request.path.starts_with("/gmail/"))
            .count();
        assert!(api_requests >= 60, "requests={api_requests}");
        let status = fixture.call("mail-status", json!({}));
        assert_eq!(status.data.as_ref().unwrap()["accounts"][0]["synced"], true);
        if close {
            // Each API request on a connection of its own, and the token's.
            assert!(
                world.connections as usize > api_requests,
                "connections={} requests={api_requests}",
                world.connections
            );
        } else {
            // The token's connection, and one for the API.
            assert_eq!(world.connections, 2, "requests={api_requests}");
        }
    }
}

/// Step B7's Gmail run: Gmail keeps a message's category when it goes to
/// spam or the trash, and with each category listed with its spam and trash,
/// every spam message of the owner's account was held whole. A category
/// leaves them out, as Gmail's own view of it does, so spam with a category
/// stays header-only; one the person labelled is still held whole.
#[test]
fn spam_in_a_category_stays_header_only_and_leaves_the_category() {
    let fixture = GmailFixture::new();
    {
        let mut world = fixture.server.world();
        world.add_user_label("Label_Keep", "Keep");
        world.add_message(
            "promo_spam",
            "t_promo_spam",
            &["SPAM", "CATEGORY_PROMOTIONS"],
            1_700_000_020_000,
            raw_message(
                "deals@spam.example",
                USER_EMAIL,
                "Deal",
                "ps@spam.example",
                "spam body",
            ),
        );
        world.add_message(
            "kept_spam",
            "t_kept_spam",
            &["SPAM", "CATEGORY_UPDATES", "Label_Keep"],
            1_700_000_021_000,
            raw_message(
                "a@spam.example",
                USER_EMAIL,
                "Kept",
                "ks@spam.example",
                "kept body",
            ),
        );
        world.add_message(
            "promo",
            "t_promo",
            &["INBOX", "CATEGORY_PROMOTIONS"],
            1_700_000_022_000,
            raw_message(
                "shop@example.com",
                USER_EMAIL,
                "Sale",
                "p@example.com",
                "sale body",
            ),
        );
    }
    fixture.sync_pass().unwrap();

    let shown_in = |key: &str| -> usize {
        fixture
            .engine
            .with_store(|store| {
                let mailbox = store
                    .mailboxes(loam_mail::store::AccountId(1))?
                    .into_iter()
                    .find(|m| m.provider_key == key)
                    .unwrap();
                Ok(store.list_threads(mailbox.id, None, 100)?.len())
            })
            .unwrap()
    };
    assert_eq!(shown_in("CATEGORY_PROMOTIONS"), 1, "only the inbox message");
    assert_eq!(shown_in("CATEGORY_UPDATES"), 0);
    assert_eq!(shown_in("SPAM"), 2);
    let log = fixture.server.take_log();
    let raw = |id: &str| {
        log.iter()
            .any(|r| r.path.ends_with(&format!("/messages/{id}")) && r.query.contains("format=raw"))
    };
    assert!(
        !raw("promo_spam"),
        "spam with only a category is held from its metadata"
    );
    assert!(raw("kept_spam"), "spam the person labelled is held whole");
    assert!(raw("promo"));

    // The inbox message goes to spam: it leaves the category.
    {
        let mut world = fixture.server.world();
        world.add_labels("promo", &["SPAM"]);
        world.remove_labels("promo", &["INBOX"]);
    }
    fixture.sync_pass().unwrap();
    assert_eq!(shown_in("CATEGORY_PROMOTIONS"), 0);
    assert_eq!(shown_in("SPAM"), 3);

    // And comes back: it is in the category again.
    {
        let mut world = fixture.server.world();
        world.remove_labels("promo", &["SPAM"]);
        world.add_labels("promo", &["INBOX"]);
    }
    fixture.sync_pass().unwrap();
    assert_eq!(shown_in("CATEGORY_PROMOTIONS"), 1);
    assert_eq!(shown_in("SPAM"), 2);

    // The same through the trash, and a star on spam leaves its category
    // as it was.
    {
        let mut world = fixture.server.world();
        world.add_labels("promo", &["TRASH"]);
        world.add_labels("promo_spam", &["STARRED"]);
    }
    fixture.sync_pass().unwrap();
    assert_eq!(shown_in("CATEGORY_PROMOTIONS"), 0);
    assert_eq!(shown_in("TRASH"), 1);
    {
        let mut world = fixture.server.world();
        world.remove_labels("promo", &["TRASH"]);
    }
    fixture.sync_pass().unwrap();
    assert_eq!(shown_in("CATEGORY_PROMOTIONS"), 1);
    assert_eq!(shown_in("TRASH"), 0);
    assert_eq!(shown_in("SPAM"), 2);
}
