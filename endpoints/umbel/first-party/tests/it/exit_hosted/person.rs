//! Section 14's points 5 (approval over MCP) and 9 (forget still holds), on the deployment of
//! [`crate::support::hosted`].
//!
//! - **5, over MCP.** bo's agent proposes a change to `alpha`'s handbook, whose area sets
//!   `approve_over_mcp`. ada's client is sent one URL-mode elicitation and no form, and is asked
//!   again while the decision is pending. ada logs in on the person page with the `acr` and user
//!   verification (a password alone is refused), sees the preview and approves on one process;
//!   the retry through the other applies the proposal (version 4, `mcp-elicitation`, `verified`).
//!   cy, the enterprise-managed user, confirms a memory record the same way. Each of the section's
//!   refusals is checked, and at the command line `idp/ada` approves at a terminal and is refused
//!   a draft of `human:ada`'s legacy memory as self-approval.
//! - **9.** ada's record is confirmed on the person page, then forgotten over MCP; its canaries
//!   are in no file of the workspace afterwards.
use crate::support;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use support::binary::Bin;
use support::hosted::{self, Asked, Browser, Deployment, accepted, asked, call, call_with, result};
use umbel_testkit_idp::{ScriptedLogin, TestIdp};

/// Every scope a person-gated call needs: `knowledge-approve` and `memory-confirm` need
/// `approve:<space>` beside `write:<space>` (section 5.2), which [`hosted::ALL_SCOPES`] lacks.
const SCOPES: &str = "umbel:read umbel:write umbel:approve";

/// The handbook document bo proposes to change, and its new content.
const DOC: &str = "handbook/everyone";
const FILE: &str = "spaces/alpha/handbook/everyone.md";

fn updated(n: u32) -> String {
    hosted::document(
        "Shared rollout",
        &[],
        &format!("The rollout glossary anyone may read, now with rollback step {n}."),
    )
}

/// Whether an answer asks for anything (an `input_required`).
fn asks(answer: &Value) -> bool {
    answer["result"]["resultType"] == "input_required"
}

/// The error code of a call's answer, which must be a refusal, never a prompt.
#[track_caller]
fn refused(answer: &Value) -> String {
    assert!(!asks(answer), "a person was asked: {answer}");
    let result = result(answer);
    assert_eq!(result["success"], json!(false), "{answer}");
    result["error"]["code"].as_str().unwrap().to_owned()
}

/// A successful call's `CommandResult`.
#[track_caller]
fn succeeded(answer: &Value) -> Value {
    let result = result(answer);
    assert_eq!(result["success"], json!(true), "{answer}");
    result
}

/// The page's text, HTML-unescaped enough to search it.
fn unescaped(page: &str) -> String {
    page.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn approve(id: &str) -> Value {
    json!({ "space": "alpha", "proposal": id })
}

/// The content hash of `doc` as `token`'s caller lists it.
async fn content_hash(deployment: &Deployment, token: &str, doc: &str) -> String {
    let listed = hosted::data(
        &deployment.client(),
        token,
        "knowledge-list",
        json!({ "space": "alpha", "prefix": doc }),
    )
    .await;
    listed["documents"][0]["contentHash"]
        .as_str()
        .unwrap_or_else(|| panic!("{listed}"))
        .to_owned()
}

/// `token`'s caller proposes [`updated`]`(n)` for [`DOC`] under the key `key`; the proposal's id.
async fn propose(deployment: &Deployment, token: &str, key: &str, n: u32) -> String {
    let base = content_hash(deployment, token, DOC).await;
    let proposed = hosted::data(
        &deployment.client(),
        token,
        "knowledge-propose",
        json!({
            "space": "alpha",
            "idempotency_key": key,
            "change": { "op": "update", "doc": DOC, "baseHash": base, "content": updated(n) },
            "rationale": "The procedure changed in October.",
            "evidence": [{ "kind": "text", "ref": "release notes" }],
        }),
    )
    .await;
    proposed["proposal"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{proposed}"))
        .to_owned()
}

/// Proposal `id` as `token`'s caller is shown it.
async fn proposal(deployment: &Deployment, token: &str, id: &str) -> Value {
    hosted::data(
        &deployment.client(),
        token,
        "knowledge-proposal-show",
        json!({ "space": "alpha", "proposal": id }),
    )
    .await["proposal"]
        .clone()
}

/// The journal's entries for `command`.
fn journal(deployment: &Deployment, command: &str) -> Vec<Value> {
    std::fs::read_to_string(deployment.path("state/journal.jsonl"))
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|entry| entry["command"] == command)
        .collect()
}

/// How many `command` calls succeeded, by the journal.
fn successes(deployment: &Deployment, command: &str) -> usize {
    journal(deployment, command)
        .iter()
        .filter(|entry| entry["result"]["success"] == true)
        .count()
}

/// The record `id` as `token`'s caller reads it.
async fn record(deployment: &Deployment, token: &str, id: &str) -> Value {
    hosted::data(
        &deployment.client(),
        token,
        "memory-show",
        json!({ "space": "alpha", "id": id }),
    )
    .await["record"]
        .clone()
}

/// `token`'s caller's agent remembers `input` in `alpha`; the record's id and content hash.
async fn remember(deployment: &Deployment, token: &str, input: Value) -> (String, String) {
    let remembered = hosted::data(&deployment.client(), token, "memory-remember", input).await;
    let id = remembered["id"].as_str().unwrap().to_owned();
    let shown = record(deployment, token, &id).await;
    assert_eq!(shown["provenance"]["authority"], "agent", "{shown}");
    (id, shown["contentHash"].as_str().unwrap().to_owned())
}

/// Log in as `user` on the page of `prompt` with the namespace's `acr` and a user-verifying
/// method, through the balancer, and decide `decision` on process `on`; the page shown.
async fn decide_on(
    deployment: &Deployment,
    prompt: &Asked,
    user: &str,
    decision: &str,
    on: usize,
) -> String {
    let browser = Browser::new(deployment);
    let logged = browser
        .login(
            &prompt.path(),
            ScriptedLogin::user(user)
                .acr(Some("phr"))
                .amr(["hwk", "pin"]),
        )
        .await;
    assert_eq!(logged.page.status, 200, "{}", logged.page.text);
    let served = deployment.balancer.served(on);
    deployment.balancer.next_to(on);
    let decided = browser.decide(&prompt.path(), &logged, decision).await;
    assert_eq!(decided.status, 200, "{}", decided.text);
    assert_eq!(
        deployment.balancer.served(on),
        served + 1,
        "decided on {on}"
    );
    unescaped(&logged.page.text)
}

/// The retry of `tool` with `arguments` carrying `state`, sent to process `on` alone (through the
/// balancer).
async fn retry_on(
    deployment: &Deployment,
    token: &str,
    tool: &str,
    arguments: Value,
    state: &str,
    on: usize,
) -> Value {
    let served = deployment.balancer.served(on);
    deployment.balancer.next_to(on);
    let answer = call_with(
        &deployment.client(),
        token,
        tool,
        arguments,
        accepted(state),
    )
    .await;
    assert_eq!(
        deployment.balancer.served(on),
        served + 1,
        "retried on {on}"
    );
    answer
}

// ─── 5. Approval over MCP ────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn approval_over_mcp() {
    let deployment = Deployment::start("", &super::documents()).await;
    let client = deployment.client();
    let ada = deployment.login_token_for("ada", hosted::APP, SCOPES).await;
    let bo = deployment.login_token_for("bo", hosted::APP, SCOPES).await;
    super::refresh(&deployment, &ada, "alpha").await;
    let original = std::fs::read_to_string(deployment.path(FILE)).unwrap();

    // bo's agent proposes in the `approve_over_mcp` area.
    let id = propose(&deployment, &bo, "k1", 1).await;
    assert_eq!(proposal(&deployment, &ada, &id).await["state"], "pending");

    // ada's client: one URL-mode elicitation, no form, a link holding no identity and a message
    // of ids alone.
    let first = call(&client, &ada, "knowledge-approve", approve(&id)).await;
    let prompt = asked(&first);
    assert!(
        prompt.url.starts_with("https://127.0.0.1/mcp/d/"),
        "{}",
        prompt.url
    );
    let message = first["result"]["inputRequests"]["relay"]["params"]["message"]
        .as_str()
        .unwrap();
    assert_eq!(
        message,
        format!("Open the link to review knowledge-approve (proposal {id}) in alpha")
    );
    assert!(
        !first.to_string().contains("\"form\"") && !first.to_string().contains("requestedSchema"),
        "no form: {first}"
    );
    // Retried while pending, through either process: asked again with the same link.
    for on in [0, 1] {
        let again = asked(
            &retry_on(
                &deployment,
                &ada,
                "knowledge-approve",
                approve(&id),
                &prompt.state,
                on,
            )
            .await,
        );
        assert_eq!(again.url, prompt.url);
    }

    // Refused before the page decides anything:
    // - a form answer, with the decision's own state or with none, is asked again;
    for extra in [
        json!({
            "inputResponses": { "relay": { "action": "accept", "content": { "confirm": true } } },
            "requestState": prompt.state,
        }),
        json!({ "inputResponses": { "confirmation": { "action": "accept", "content": { "confirm": true } } } }),
    ] {
        let form = call_with(&client, &ada, "knowledge-approve", approve(&id), extra).await;
        asked(&form);
    }
    // - `confirm: true` is input like any other, never an acknowledgement;
    let acknowledged = call(
        &client,
        &ada,
        "knowledge-approve",
        json!({ "space": "alpha", "proposal": id, "confirm": true }),
    )
    .await;
    assert_eq!(refused(&acknowledged), "VALIDATION_ERROR");
    // - bo opening ada's link: "another person", no form, nothing decided;
    let browser = Browser::new(&deployment);
    let bos = browser
        .login(&prompt.path(), ScriptedLogin::user("bo"))
        .await;
    assert_eq!(bos.page.status, 403, "{}", bos.page.text);
    assert!(
        bos.page.text.contains("This request is for another person"),
        "{}",
        bos.page.text
    );
    assert!(bos.form.is_none());
    assert!(!bos.page.text.contains(&id), "bo is shown nothing of it");
    // - a login without user verification (a password alone);
    let unverified = browser
        .login(&prompt.path(), ScriptedLogin::user("ada").amr(["pwd"]))
        .await;
    assert_eq!(unverified.page.status, 403, "{}", unverified.page.text);
    assert!(
        unverified
            .page
            .text
            .contains("PERSON_VERIFICATION_INSUFFICIENT"),
        "{}",
        unverified.page.text
    );
    assert!(unverified.form.is_none());
    // each leaves the decision pending.
    let pending = asked(
        &call_with(
            &client,
            &ada,
            "knowledge-approve",
            approve(&id),
            accepted(&prompt.state),
        )
        .await,
    );
    assert_eq!(pending.url, prompt.url);
    assert_eq!(
        std::fs::read_to_string(deployment.path(FILE)).unwrap(),
        original
    );

    // ada logs in with the `acr` and user verification, sees the preview, and approves on
    // process 0.
    let page = decide_on(&deployment, &prompt, "ada", "approve", 0).await;
    assert!(
        page.contains(&format!("Proposal {id} (version 5), pending")),
        "{page}"
    );
    assert!(page.contains("<code>knowledge-approve</code>"), "{page}");
    assert!(
        page.contains("now with rollback step 1."),
        "the diff: {page}"
    );

    // Refused after the decision, before ada's own retry:
    // - ada's decision retried by another client of hers is asked anew, for a decision of its own;
    let other = deployment
        .login_token_for("ada", hosted::OTHER_APP, SCOPES)
        .await;
    let borrowed = asked(
        &call_with(
            &client,
            &other,
            "knowledge-approve",
            approve(&id),
            accepted(&prompt.state),
        )
        .await,
    );
    assert_ne!(borrowed.url, prompt.url);
    // - ada's state presented by bo, who is no approver, is refused before anyone is asked.
    let presented = call_with(
        &client,
        &bo,
        "knowledge-approve",
        approve(&id),
        accepted(&prompt.state),
    )
    .await;
    assert_eq!(refused(&presented), "PROPOSAL_APPROVER_NOT_ALLOWED");
    assert_eq!(
        std::fs::read_to_string(deployment.path(FILE)).unwrap(),
        original
    );
    // - ada's state presented by cy, who is an approver: the state is ada's alone, so cy is asked
    //   anew under a link of her own and nothing is applied.
    let cy_token = deployment.enterprise_token("cy", SCOPES).await;
    let as_cy = call_with(
        &client,
        &cy_token,
        "knowledge-approve",
        approve(&id),
        accepted(&prompt.state),
    )
    .await;
    assert!(asks(&as_cy), "{as_cy}");
    assert_ne!(asked(&as_cy).url, prompt.url);
    assert_eq!(
        std::fs::read_to_string(deployment.path(FILE)).unwrap(),
        original
    );

    // The retry, through the other process, applies the proposal.
    let ran = succeeded(
        &retry_on(
            &deployment,
            &ada,
            "knowledge-approve",
            approve(&id),
            &prompt.state,
            1,
        )
        .await,
    );
    assert_eq!(ran["data"]["applied"], true, "{ran}");
    assert_eq!(
        std::fs::read_to_string(deployment.path(FILE)).unwrap(),
        updated(1)
    );
    // Proposal version 5: decided over MCP, verified on the person page, in the namespace `idp`.
    let applied = proposal(&deployment, &ada, &id).await;
    assert_eq!(applied["version"], 5, "{applied}");
    assert_eq!(applied["state"], "applied", "{applied}");
    let decision = &applied["decision"];
    assert_eq!(decision["channel"], "mcp-elicitation", "{applied}");
    assert_eq!(
        decision["by"],
        json!({ "kind": "human", "id": "idp/ada" }),
        "{applied}"
    );
    assert_eq!(decision["assurance"]["level"], "verified", "{decision}");
    assert_eq!(decision["assurance"]["method"], "person-page", "{decision}");
    assert_eq!(decision["assurance"]["namespace"], "idp", "{decision}");
    assert_eq!(decision["assurance"]["acr"], "phr", "{decision}");
    assert!(
        decision["assurance"]["authTime"]
            .as_str()
            .unwrap()
            .ends_with('Z'),
        "{decision}"
    );
    assert_eq!(applied["exception"], Value::Null, "{applied}");

    // Replaying the retry, through either process, runs nothing again.
    for on in [0, 1] {
        let replay = retry_on(
            &deployment,
            &ada,
            "knowledge-approve",
            approve(&id),
            &prompt.state,
            on,
        )
        .await;
        assert_eq!(
            refused(&replay),
            "PROPOSAL_STATE_INVALID",
            "replayed on {on}"
        );
    }
    assert_eq!(successes(&deployment, "knowledge-approve"), 1);
    assert_eq!(journal(&deployment, "person-decide").len(), 1);

    // ada's token without the page: a second proposal's state, never decided, is asked again
    // however often it is presented, through either process, and nothing is applied.
    let second = propose(&deployment, &bo, "k2", 2).await;
    let without = asked(&call(&client, &ada, "knowledge-approve", approve(&second)).await);
    for on in [0, 1] {
        let again = asked(
            &retry_on(
                &deployment,
                &ada,
                "knowledge-approve",
                approve(&second),
                &without.state,
                on,
            )
            .await,
        );
        assert_eq!(again.url, without.url);
    }
    assert_eq!(
        proposal(&deployment, &ada, &second).await["state"],
        "pending"
    );
    assert_eq!(successes(&deployment, "knowledge-approve"), 1);

    // cy, the enterprise-managed user (an ID token at `idp`, an ID-JAG, an access token at `as`),
    // confirms a memory record of her agent's the same way, her page login at `idp` matched to
    // her token from `as` in the one namespace `idp`.
    let cy = deployment.enterprise_token("cy", SCOPES).await;
    let shown = hosted::data(&client, &cy, "auth-show", json!({})).await;
    assert_eq!(shown["principal"]["onBehalfOf"], "idp/cy", "{shown}");
    let (note, hash) = remember(
        &deployment,
        &cy,
        json!({ "space": "alpha", "class": "semantic", "subject": "Rollback windows", "text": "Rollbacks of the staging fleet wait for the quiet hour." }),
    )
    .await;
    let input = json!({ "space": "alpha", "id": note, "contentHash": hash });
    let confirm = asked(&call(&client, &cy, "memory-confirm", input.clone()).await);
    let again = asked(
        &retry_on(
            &deployment,
            &cy,
            "memory-confirm",
            input.clone(),
            &confirm.state,
            1,
        )
        .await,
    );
    assert_eq!(again.url, confirm.url);
    let page = decide_on(&deployment, &confirm, "cy", "approve", 1).await;
    assert!(
        page.contains("Rollbacks of the staging fleet wait for the quiet hour."),
        "the preview: {page}"
    );
    let confirmed = succeeded(
        &retry_on(
            &deployment,
            &cy,
            "memory-confirm",
            input.clone(),
            &confirm.state,
            0,
        )
        .await,
    );
    assert_eq!(confirmed["data"]["authority"], "person", "{confirmed}");
    let note_shown = record(&deployment, &cy, &note).await;
    let confirmation = &note_shown["provenance"]["confirmation"];
    assert_eq!(confirmation["by"], "human:idp/cy", "{note_shown}");
    assert_eq!(
        confirmation["assurance"]["level"], "verified",
        "{note_shown}"
    );
    assert_eq!(
        confirmation["assurance"]["method"], "person-page",
        "{note_shown}"
    );
    assert_eq!(
        confirmation["assurance"]["namespace"], "idp",
        "{note_shown}"
    );
    let replay = retry_on(&deployment, &cy, "memory-confirm", input, &confirm.state, 1).await;
    assert!(
        asks(&replay) || result(&replay)["success"] == false,
        "{replay}"
    );
    assert_eq!(successes(&deployment, "memory-confirm"), 1);

    // ─── At the command line ────────────────────────────────────────────────────────────────
    cli_half(deployment, &bo).await;
}

/// The curator and its draft target, for the command line's half (the hosted processes run
/// without it).
const CURATOR: &str = r#"
[plugins.curator]
source = "compiled:curator"
[plugins.curator.grants.records_write]
allow = ["alpha"]
[plugins.curator.config.spaces.alpha]
collection = "handbook"
prefix = "learned"

[plugins.knowledge.config.drafters.curator.targets.alpha]
collection = "handbook"
prefix = "learned"
"#;

/// [`hosted::config`] with the curator enabled and `local_id` as the command line's person.
fn cli_config(kit: &TestIdp, local: &str) -> String {
    let text = hosted::config(kit, CURATOR);
    let enabled = r#"enabled = ["sources", "knowledge", "memory", "hold"]"#;
    assert!(text.contains(enabled));
    let text = text.replacen(
        enabled,
        r#"enabled = ["sources", "knowledge", "memory", "hold", "curator"]"#,
        1,
    );
    let operator = "local_id = \"idp/ada\"";
    assert!(text.contains(operator));
    let text = text.replacen(operator, &format!("local_id = \"{local}\""), 1);
    if local.contains('/') {
        return text;
    }
    // A legacy operator is no principal of a hosted mode (section 4.6): the workspace's own mode
    // `none`, as before phase 5, writes as them.
    let mode = "mode = \"oauth\"";
    assert!(text.contains(mode));
    text.replacen(mode, "mode = \"none\"", 1)
}

const DAY: i64 = 86_400_000;

/// Section 14 point 5's last item, through the real binary on the deployment's workspace once
/// its processes are gone (they hold the workspace while they run): `idp/ada` approves bo's
/// proposal at a terminal (`terminal` assurance), and a draft of `human:ada`'s legacy memory is
/// her own through `principal.equivalents`, so approving it is self-approval.
async fn cli_half(mut deployment: Deployment, bo: &str) {
    // bo's third proposal, made over MCP while the processes run.
    let third = propose(&deployment, bo, "k3", 3).await;
    for server in &mut deployment.servers {
        server.kill();
    }
    let scratch = tempfile::tempdir().unwrap();
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    let mut bin = Bin::new(scratch.path(), "", now);
    bin.ws = deployment.dir.path().to_path_buf();
    bin.configure(&cli_config(&deployment.kit, "idp/ada"));

    // `idp/ada` at a terminal: the preview, then applied, at `terminal` assurance.
    let (code, approved, terminal) = bin.at_terminal(
        "knowledge-approve",
        &json!({ "space": "alpha", "proposal": third }),
    );
    assert_eq!(code, 0, "{approved}\n{terminal}");
    assert_eq!(approved["success"], true, "{approved}");
    assert!(terminal.contains(&third), "the preview first: {terminal}");
    let shown = bin.call(
        "knowledge-proposal-show",
        &json!({ "space": "alpha", "proposal": third }),
    );
    let applied = &support::data(&shown)["proposal"];
    assert_eq!(applied["state"], "applied", "{applied}");
    assert_eq!(applied["decision"]["channel"], "terminal", "{applied}");
    assert_eq!(
        applied["decision"]["by"],
        json!({ "kind": "human", "id": "idp/ada" }),
        "{applied}"
    );
    assert_eq!(
        applied["decision"]["assurance"],
        json!({ "level": "terminal", "method": "cli-terminal" }),
        "{applied}"
    );
    assert_eq!(
        std::fs::read_to_string(deployment.path(FILE)).unwrap(),
        updated(3)
    );

    // `human:ada`'s legacy memory: a fact remembered at a terminal in two sessions, shared with
    // the space, while the command line is still `ada`.
    bin.configure(&cli_config(&deployment.kit, "ada"));
    let mut ids = Vec::new();
    for session in ["s1", "s2"] {
        let remembered = bin.person(
            "memory-remember",
            &json!({
                "space": "alpha", "class": "semantic", "subject": "Staging rollback flag",
                "text": "Roll back staging with the canary flag.", "share": "space",
                "session": session,
            }),
        );
        ids.push(
            support::data(&remembered)["id"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    assert_eq!(
        ids[0], ids[1],
        "the second session observes the same record"
    );
    let legacy = bin.call("memory-show", &json!({ "space": "alpha", "id": ids[0] }));
    assert_eq!(
        support::data(&legacy)["record"]["scope"]["principal"],
        "human:ada",
        "{legacy}"
    );

    // Eight days on, the curator drafts it, and `idp/ada` approving the draft is refused as
    // self-approval: `human:ada` is `human:idp/ada` through `principal.equivalents`.
    bin.configure(&cli_config(&deployment.kit, "idp/ada"));
    bin.at(now + 8 * DAY);
    let run = bin.call("curator-run", &json!({ "space": "alpha" }));
    let run = support::data(&run);
    assert_eq!(run["counts"]["drafted"], 1, "{run}");
    let draft = run["proposals"][0].as_str().unwrap().to_owned();
    let shown = bin.call(
        "knowledge-proposal-show",
        &json!({ "space": "alpha", "proposal": draft }),
    );
    let pending = &support::data(&shown)["proposal"];
    assert_eq!(
        pending["evidence"][0]["principal"], "human:ada",
        "{pending}"
    );
    let (code, refused, terminal) = bin.at_terminal(
        "knowledge-approve",
        &json!({ "space": "alpha", "proposal": draft }),
    );
    assert_ne!(code, 0, "{refused}\n{terminal}");
    assert_eq!(
        refused["error"]["code"], "PROPOSAL_SELF_APPROVAL",
        "{refused}"
    );
    let shown = bin.call(
        "knowledge-proposal-show",
        &json!({ "space": "alpha", "proposal": draft }),
    );
    assert_eq!(support::data(&shown)["proposal"]["state"], "pending");
}

// ─── 9. Forget still holds ───────────────────────────────────────────────────────────────────

/// The shared stores section 14 point 9 names, each with its write-ahead log and shared memory.
const SHARED: [&str; 4] = [
    "state/shared/person.sqlite3",
    "state/shared/tasks.sqlite3",
    "state/usage/usage.sqlite3",
    "state/shared/nonces.sqlite3",
];

#[cfg(windows)]
fn read_workspace_file_with_retry_hook<F: FnMut()>(
    path: &Path,
    mut on_retry: F,
) -> std::io::Result<Vec<u8>> {
    // Win32 `ERROR_LOCK_VIOLATION` (33); 80 retries * 25 ms = 2 s max wait per file.
    const ERROR_LOCK_VIOLATION: i32 = 33;
    const LOCK_RETRIES: usize = 80;
    const LOCK_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(25);

    for attempt in 0..=LOCK_RETRIES {
        match std::fs::read(path) {
            Ok(bytes) => return Ok(bytes),
            Err(error)
                if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION) && attempt < LOCK_RETRIES =>
            {
                on_retry();
                std::thread::sleep(LOCK_RETRY_DELAY);
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("loop returns on Ok or final Err")
}

/// Read one file of a live workspace, retrying Windows `ERROR_LOCK_VIOLATION` (os error 33) for a
/// bounded window when a running server briefly holds a mandatory byte-range lock (such as a live
/// SQLite WAL `-shm` file during a write or checkpoint; #5241). Unlike #5062's end-of-test scans,
/// this file scans while both `serve --http` processes stay live, so stopping the servers is not
/// available here; skipping locked files would weaken the privacy check, so a persistent lock
/// still returns the OS error to fail the test.
fn read_workspace_file(path: &Path) -> std::io::Result<Vec<u8>> {
    #[cfg(windows)]
    {
        read_workspace_file_with_retry_hook(path, || {})
    }
    #[cfg(not(windows))]
    {
        std::fs::read(path)
    }
}

/// The files of [`SHARED`] that exist, and the needles found in any of them.
fn in_shared(
    deployment: &Deployment,
    needles: &[Vec<u8>],
) -> (Vec<String>, Vec<(PathBuf, String)>) {
    let mut present = Vec::new();
    let mut found = Vec::new();
    for store in SHARED {
        for suffix in ["", "-wal", "-shm"] {
            let path = deployment.path(&format!("{store}{suffix}"));
            let bytes = match read_workspace_file(&path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => panic!("scanning {}: {error}", path.display()),
            };
            present.push(format!("{store}{suffix}"));
            for needle in needles {
                if bytes.windows(needle.len()).any(|w| w == needle.as_slice()) {
                    found.push((path.clone(), String::from_utf8_lossy(needle).into_owned()));
                }
            }
        }
    }
    (present, found)
}

/// Scan every file under `root` for `needles`, restarting from `root` up to 5 times if a running
/// process removes a file during the walk (`ErrorKind::NotFound`), and reading each file through
/// `read_file`.
fn try_scan_workspace_with<F>(
    root: &Path,
    needles: &[Vec<u8>],
    mut read_file: F,
) -> Result<Vec<(PathBuf, String)>, (PathBuf, std::io::Error)>
where
    F: FnMut(&Path) -> std::io::Result<Vec<u8>>,
{
    const MAX_NOT_FOUND_SCANS: usize = 5;

    fn scan<F>(
        dir: &Path,
        needles: &[Vec<u8>],
        read_file: &mut F,
        found: &mut Vec<(PathBuf, String)>,
    ) -> Result<(), (PathBuf, std::io::Error)>
    where
        F: FnMut(&Path) -> std::io::Result<Vec<u8>>,
    {
        for entry in std::fs::read_dir(dir).map_err(|error| (dir.to_path_buf(), error))? {
            let path = entry.map_err(|error| (dir.to_path_buf(), error))?.path();
            let meta = std::fs::symlink_metadata(&path).map_err(|error| (path.clone(), error))?;
            if meta.is_dir() {
                scan(&path, needles, read_file, found)?;
            } else if meta.is_file() {
                let bytes = read_file(&path).map_err(|error| (path.clone(), error))?;
                for needle in needles {
                    if bytes.windows(needle.len()).any(|w| w == needle.as_slice()) {
                        found.push((path.clone(), String::from_utf8_lossy(needle).into_owned()));
                    }
                }
            }
        }
        Ok(())
    }

    for attempt in 1..=MAX_NOT_FOUND_SCANS {
        let mut found = Vec::new();
        match scan(root, needles, &mut read_file, &mut found) {
            Ok(()) => return Ok(found),
            Err((_, error))
                if error.kind() == std::io::ErrorKind::NotFound
                    && attempt < MAX_NOT_FOUND_SCANS => {}
            Err(err) => return Err(err),
        }
    }
    unreachable!("loop returns on Ok or final Err")
}

fn try_scan_workspace(
    root: &Path,
    needles: &[Vec<u8>],
) -> Result<Vec<(PathBuf, String)>, (PathBuf, std::io::Error)> {
    try_scan_workspace_with(root, needles, read_workspace_file)
}

/// Every file of the workspace holding a needle, scanned again from the start when a running
/// process removes a file during the walk (as `tests/support/person_canaries.rs` does).
fn anywhere(deployment: &Deployment, needles: &[Vec<u8>]) -> Vec<(PathBuf, String)> {
    match try_scan_workspace(deployment.dir.path(), needles) {
        Ok(found) => found,
        Err((path, error)) if error.kind() == std::io::ErrorKind::NotFound => {
            panic!(
                "the workspace kept changing under the scan ({}: {error})",
                path.display()
            )
        }
        Err((path, error)) => panic!("scanning the workspace ({}): {error}", path.display()),
    }
}

#[test]
fn workspace_scan_retries_transient_not_found_and_fails_when_persistent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("canary.txt");
    let canary = support::canary('n');
    std::fs::write(&path, canary.as_bytes()).unwrap();
    let needles = support::needles(&[canary.as_str()]);

    // A transient NotFound restarts the scan from the root and still detects the canary.
    let mut reads = 0usize;
    let found = try_scan_workspace_with(dir.path(), &needles, |p| {
        reads += 1;
        if reads == 1 {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
        }
        read_workspace_file(p)
    })
    .unwrap();
    assert_eq!(reads, 2);
    assert_eq!(found, vec![(path.clone(), canary)]);

    // Persistent NotFound exhausts the 5-scan bound and returns NotFound.
    let mut persistent_reads = 0usize;
    let (failed_path, error) = try_scan_workspace_with(dir.path(), &needles, |_| {
        persistent_reads += 1;
        Err(std::io::Error::from(std::io::ErrorKind::NotFound))
    })
    .unwrap_err();
    assert_eq!(persistent_reads, 5);
    assert_eq!(failed_path, path);
    assert_eq!(error.kind(), std::io::ErrorKind::NotFound);

    // Other unreadable errors fail on the first attempt without retrying.
    let mut denied_reads = 0usize;
    let (denied_path, denied_err) = try_scan_workspace_with(dir.path(), &needles, |_| {
        denied_reads += 1;
        Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
    })
    .unwrap_err();
    assert_eq!(denied_reads, 1);
    assert_eq!(denied_path, path);
    assert_eq!(denied_err.kind(), std::io::ErrorKind::PermissionDenied);
}

#[cfg(windows)]
#[test]
fn workspace_scan_retries_windows_lock_violation_and_fails_when_persistent() {
    use std::io::Write;

    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("state").join("usage");
    std::fs::create_dir_all(&nested).unwrap();
    let path = nested.join("usage.sqlite3-shm");
    let canary = support::canary('w');
    let needles = support::needles(&[canary.as_str()]);

    let mut locked = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)
        .unwrap();
    locked.write_all(canary.as_bytes()).unwrap();
    locked.flush().unwrap();
    locked.try_lock().unwrap();

    // Control: a direct `std::fs::read` on the locked file reproduces Windows os error 33.
    let direct_err = std::fs::read(&path).unwrap_err();
    assert_eq!(
        direct_err.raw_os_error(),
        Some(33),
        "expected ERROR_LOCK_VIOLATION (33), got {direct_err:?}"
    );

    // Release the lock only after the first `ERROR_LOCK_VIOLATION` is observed: bounded retry
    // succeeds deterministically and still detects the canary once unlocked.
    let mut held = Some(locked);
    let mut retries = 0usize;
    let found = try_scan_workspace_with(dir.path(), &needles, |p| {
        read_workspace_file_with_retry_hook(p, || {
            retries += 1;
            if let Some(file) = held.take() {
                file.unlock().unwrap();
            }
        })
    })
    .unwrap();
    assert_eq!(retries, 1);
    assert_eq!(found, vec![(path.clone(), canary)]);

    // A persistently locked file exhausts the bounded retry and fails with os error 33 rather
    // than being skipped.
    let persistent = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)
        .unwrap();
    persistent.try_lock().unwrap();
    let (failed_path, error) = try_scan_workspace(dir.path(), &needles).unwrap_err();
    persistent.unlock().unwrap();
    assert_eq!(failed_path, path);
    assert_eq!(
        error.raw_os_error(),
        Some(33),
        "expected ERROR_LOCK_VIOLATION (33), got {error:?}"
    );
}

/// Poll the task `id` as `token`'s caller until it leaves `working`; its last `tasks/get`.
async fn finished(deployment: &Deployment, token: &str, id: &str) -> Value {
    let client = deployment.client();
    for _ in 0..600 {
        let reply = hosted::rpc(
            &client,
            Some(token),
            "tasks/get",
            Some(id),
            json!({ "taskId": id, "_meta": hosted::meta(true) }),
        )
        .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let got = reply.json();
        if got["result"]["status"] != "working" {
            return got;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("task {id} still working");
}

/// ada's record of point 9, confirmed through the person page, and what the checks need.
struct Confirmed {
    deployment: Deployment,
    ada: String,
    id: String,
    task: String,
    canaries: Vec<String>,
    needles: Vec<Vec<u8>>,
}

/// Section 14 point 9 up to the forget: a task of ada's in the task store; ada's agent's record,
/// a fresh canary in its subject, text, tag, constraint and source; asked to confirm it, ada
/// decides on the page on one process (the page renders the record's text as the preview) and the
/// retry through the other confirms it (`verified`); ada's confirmation `requestState` presented
/// by bo confirms nothing; and the control, that the probe sees the indexed canaries on disk
/// before the forget while the shared stores, all present, hold none.
async fn confirmed_on_the_page() -> Confirmed {
    let deployment = Deployment::start("", &super::documents()).await;
    let client = deployment.client();
    let ada = deployment.login_token_for("ada", hosted::APP, SCOPES).await;
    let bo = deployment.login_token_for("bo", hosted::APP, SCOPES).await;
    // The task store holds a task of ada's: the handbook's refresh, polled through the balancer.
    let started = call_with(
        &client,
        &ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
        json!({ "task": {} }),
    )
    .await;
    assert_eq!(started["result"]["resultType"], "task", "{started}");
    let task = started["result"]["taskId"].as_str().unwrap().to_owned();
    let done = finished(&deployment, &ada, &task).await;
    assert_eq!(done["result"]["status"], "completed", "{done}");

    let canaries: Vec<String> = ['b', 'c', 'd', 'f', 'g']
        .into_iter()
        .map(support::canary)
        .collect();
    let [subject, text, tag, constraint, source] = &canaries[..] else {
        unreachable!()
    };
    let (id, hash) = remember(
        &deployment,
        &ada,
        json!({
            "space": "alpha", "class": "semantic",
            "subject": format!("{subject} rollbacks"),
            "text": format!("Roll back staging with the {text} flag."),
            "tags": [tag],
            "constraints": [format!("staging only {constraint}")],
            "sources": [{ "resource": format!("notes/{source}.md") }],
        }),
    )
    .await;
    let needles = support::needles(&canaries.iter().map(String::as_str).collect::<Vec<_>>());

    let input = json!({ "space": "alpha", "id": id, "contentHash": hash });
    let prompt = asked(&call(&client, &ada, "memory-confirm", input.clone()).await);
    assert!(!prompt.url.contains(text.as_str()));
    let page = decide_on(&deployment, &prompt, "ada", "approve", 0).await;
    assert!(
        page.contains(&format!("Roll back staging with the {text} flag.")),
        "the preview: {page}"
    );
    // ada's confirmation `requestState` presented by bo confirms nothing: ada's record is not
    // bo's, so his call is refused or asked anew, never run.
    let presented = call_with(
        &client,
        &bo,
        "memory-confirm",
        input.clone(),
        accepted(&prompt.state),
    )
    .await;
    assert!(
        asks(&presented) || result(&presented)["success"] == false,
        "{presented}"
    );
    if asks(&presented) {
        assert_ne!(asked(&presented).url, prompt.url);
    }
    assert_eq!(
        record(&deployment, &ada, &id).await["provenance"]["authority"],
        "agent"
    );
    let confirmed =
        succeeded(&retry_on(&deployment, &ada, "memory-confirm", input, &prompt.state, 1).await);
    assert_eq!(confirmed["data"]["authority"], "person", "{confirmed}");
    let shown = record(&deployment, &ada, &id).await;
    assert_eq!(
        shown["provenance"]["confirmation"]["assurance"]["level"], "verified",
        "{shown}"
    );
    assert_eq!(
        shown["provenance"]["confirmation"]["by"], "human:idp/ada",
        "{shown}"
    );

    let before = anywhere(&deployment, &needles);
    for word in [subject, text, tag] {
        assert!(
            before.iter().any(|(_, w)| w == word),
            "the probe sees {word} before the forget: {before:?}"
        );
    }
    let (present, found) = in_shared(&deployment, &needles);
    for store in SHARED {
        assert!(
            present.iter().any(|p| p == store),
            "{store} exists: {present:?}"
        );
    }
    assert!(
        found.is_empty(),
        "canaries in the shared stores before the forget: {found:?}"
    );
    Confirmed {
        deployment,
        ada,
        id,
        task,
        canaries,
        needles,
    }
}

/// No canary in `person.sqlite3`, the task store, usage, `nonces.sqlite3` or any file of the
/// workspace.
fn no_canary_left(deployment: &Deployment, needles: &[Vec<u8>], when: &str) {
    let (_, found) = in_shared(deployment, needles);
    assert!(
        found.is_empty(),
        "{when}: canaries in the shared stores: {found:?}"
    );
    let left = anywhere(deployment, needles);
    assert!(left.is_empty(), "{when}: canaries left on disk: {left:?}");
}

/// Point 9 (as amended by step 12): a record a person vouched for is changed only by a person at a
/// terminal (phase 3; 8.1 makes only `memory-confirm` person-gated over MCP), so the forget over
/// MCP is refused and the forget is the terminal's. Then the person page's decision, the task
/// store, usage and the nonces keep no canary either.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forget_at_a_terminal_still_holds_after_the_person_page() {
    let Confirmed {
        mut deployment,
        ada,
        id,
        task,
        canaries,
        needles,
    } = confirmed_on_the_page().await;
    let words: Vec<&str> = canaries.iter().map(String::as_str).collect();
    let client = deployment.client();
    let usage = hosted::data(&client, &ada, "usage-list", json!({})).await;
    support::never_mentions(&usage.to_string(), &words);
    let polled = finished(&deployment, &ada, &task).await;
    support::never_mentions(&polled.to_string(), &words);
    // Over MCP the forget is refused, even with the client's own form confirmation.
    let forget = json!({ "space": "alpha", "ids": [id] });
    let asked_to = call(&client, &ada, "memory-forget", forget.clone()).await;
    assert_eq!(
        asked_to["result"]["inputRequests"]["confirm"]["params"]["mode"], "form",
        "{asked_to}"
    );
    let state = asked_to["result"]["requestState"].as_str().unwrap();
    let refused_over_mcp = hosted::result(
        &call_with(
            &client,
            &ada,
            "memory-forget",
            forget,
            json!({
                "inputResponses": { "confirm": { "action": "accept", "content": { "confirm": true } } },
                "requestState": state,
            }),
        )
        .await,
    );
    assert_eq!(
        refused_over_mcp["error"]["code"], "MEMORY_AUTHORITY_TOO_LOW",
        "{refused_over_mcp}"
    );
    // The forget at a terminal, on the same workspace, while both processes still serve it and
    // hold its stores open.
    let scratch = tempfile::tempdir().unwrap();
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    let mut bin = Bin::new(scratch.path(), "", now);
    bin.ws = deployment.dir.path().to_path_buf();
    let (code, forgot, terminal) =
        bin.at_terminal("memory-forget", &json!({ "space": "alpha", "ids": [id] }));
    assert_eq!(code, 0, "{forgot}\n{terminal}");
    assert_eq!(support::data(&forgot)["erased"], 1, "{forgot}");
    let wal = support::data(&forgot)["wal"].as_str().unwrap().to_owned();
    // Both serving processes answer it as gone.
    for index in 0..2 {
        let gone = hosted::result(
            &call(
                &deployment.direct(index),
                &ada,
                "memory-show",
                json!({ "space": "alpha", "id": id }),
            )
            .await,
        );
        assert_eq!(
            gone["error"]["code"], "MEMORY_NOT_FOUND",
            "process {index}: {gone}"
        );
    }
    // Erased while both processes serve: the write-ahead log is clean, and no canary is on disk
    // while they run.
    assert_eq!(wal, "clean", "{forgot}");
    no_canary_left(&deployment, &needles, "after the forget, while serving");
    // Nor once the processes stop.
    for server in &mut deployment.servers {
        server.kill();
    }
    let gone = bin.call("memory-show", &json!({ "space": "alpha", "id": id }));
    assert_eq!(support::code(&gone), "MEMORY_NOT_FOUND");
    no_canary_left(&deployment, &needles, "after the forget, stopped");
}
