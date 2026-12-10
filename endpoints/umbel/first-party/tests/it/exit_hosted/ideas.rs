//! Track I, step I2 (#3627): two people (`ada` and `bo`) sharing one hosted Ideas instance under
//! `auth.mode = "oauth"` with one space per person that colleagues may read.
//!
//! Runs the exact TOML configuration from `plugins/ideas/README.md` ("A hosted instance for
//! several people") with only the ephemeral `TestIdp` issuer URLs, public URL/host, CA file and
//! person-page secret environment variable substituted. Both callers receive broad unqualified
//! scopes (`umbel:read umbel:write umbel:approve`) so host-side `writers = "person"` enforcement
//! (I1b) is proven independently of per-space scopes:
//!
//! 1. `workspace doctor` reports `plugins.grants` passing (no warning with `writers = "person"`).
//! 2. Each person captures and reviews in their own space (`ideas-review-apply` confirmed on the
//!    hosted person page at level `verified`).
//! 3. Each person calls `ideas-ask` in the other's space; `verifiedOnly: true` returns only what
//!    that space's person affirmed, while unfiltered reads include seeds marked in `attention.seeds`.
//! 4. Neither person can capture, stage, unstage, or apply in the other's space — including Ada
//!    whose subject `idp/ada` matches `principal.local_id` — and a rejected `ideas-review-apply`
//!    (covering decline, reword and affirm) leaves ideas, wordings and proposals unchanged.
//! 5. Omitting `space` on `ideas-capture` resolves to `default_space = "team"` and is refused with
//!    `FORBIDDEN` (`details.host == "STORE_WRITE_NOT_ALLOWED"`), writing nothing.

use crate::support;
use serde_json::{Value, json};
use std::process::{Command, Stdio};
use support::binary::BIN;
use support::hosted::{
    self, Browser, Deployment, PAGE_SECRET, PUBLIC_URL, accepted, asked, call, call_with, data,
    result,
};
use umbel_testkit_idp::{ScriptedLogin, TestIdp};

const README: &str = include_str!("../../../../plugins/ideas/README.md");
const SCOPES: &str = "umbel:read umbel:write umbel:approve";

/// The README's hosted multi-person TOML block, verbatim.
fn readme_hosted_config() -> String {
    let (_, rest) = README
        .split_once("## A hosted instance for several people")
        .expect("README must contain '## A hosted instance for several people'");
    let (_, rest) = rest.split_once("```toml\n").expect("hosted TOML block");
    rest.split_once("```").expect("closing fence").0.to_owned()
}

/// Bind the README's hosted configuration to `kit`'s ephemeral endpoints and TLS CA, changing
/// nothing about spaces, groups, `writers`, `default_space`, `confirmations` or `first_class_tools`.
fn bound_config(kit: &TestIdp) -> String {
    let raw = readme_hosted_config();
    assert!(raw.contains("config_version = 10"), "{raw}");
    assert!(raw.contains("writers = \"person\""), "{raw}");
    assert!(raw.contains("default_space = \"team\""), "{raw}");
    let out = raw
        .replace("https://ideas.example.com/mcp", PUBLIC_URL)
        .replace(
            "allowed_hosts = [\"ideas.example.com\"]",
            "allowed_hosts = [\"127.0.0.1\"]",
        )
        .replace(
            "client_secret_env = \"UMBEL_PERSON_CLIENT_SECRET\"",
            "client_secret_env = \"UMBEL_TEST_PERSON_SECRET\"",
        )
        .replace(
            "issuer = \"https://idp.example.com\"",
            &format!(
                "issuer = \"{}\"\nca_file = \"trust/kit.pem\"",
                kit.identity_provider().issuer()
            ),
        )
        .replace(
            "issuer = \"https://auth.example.com\"",
            &format!(
                "issuer = \"{}\"\nca_file = \"trust/kit.pem\"",
                kit.authorization_server().issuer()
            ),
        );
    assert!(
        !out.contains("example.com"),
        "unresolved placeholder in hosted README config:\n{out}"
    );
    out
}

/// Call `ideas-review-apply` via `afd-call` (confirm: true), returning the JSON-RPC response.
async fn apply_call(
    client: &support::net::Client,
    token: &str,
    input: &Value,
    extra: Value,
) -> Value {
    call_with(
        client,
        token,
        "afd-call",
        json!({
            "command": "ideas-review-apply",
            "input": input,
            "confirm": true,
        }),
        extra,
    )
    .await
}

/// Approve `prompt` on the hosted person page as `user` with a user-verified login (`phr` + `pin`),
/// keeping every checkbox item (`k=0`, `k=1`, ...) shown on the single-page review.
async fn approve_on_page(deployment: &Deployment, prompt: &hosted::Asked, user: &str) {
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
    let (login, csrf) = logged.form.clone().expect("a decision form");
    let mut fields = format!("login={login}&csrf={csrf}&page=1&decision=approve");
    let mut rest = logged.page.text.as_str();
    while let Some(at) = rest.find("name=\"k\" value=\"") {
        rest = &rest[at + "name=\"k\" value=\"".len()..];
        let end = rest.find('"').expect("closing quote on k value");
        fields.push_str(&format!("&k={}", &rest[..end]));
        rest = &rest[end..];
    }
    let posted = browser
        .client
        .send(browser.client.request(
            "POST",
            &prompt.path(),
            &[
                ("content-type", "application/x-www-form-urlencoded"),
                ("cookie", logged.cookie.as_str()),
                ("origin", hosted::ORIGIN),
            ],
            fields,
        ))
        .await;
    assert_eq!(posted.status, 200, "{}", posted.text);
}

#[track_caller]
fn assert_forbidden_write(answer: &Value) {
    let res = result(answer);
    assert_eq!(res["success"], json!(false), "expected refusal: {answer}");
    assert_eq!(res["error"]["code"], json!("FORBIDDEN"), "{answer}");
    assert_eq!(
        res["error"]["details"]["host"],
        json!("STORE_WRITE_NOT_ALLOWED"),
        "{answer}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_people_share_one_hosted_ideas_instance_with_writer_separation() {
    let deployment = Deployment::start_with(bound_config, &[]).await;
    let client = deployment.client();

    // 1. `workspace doctor` reports `plugins.grants` passing (no warning with `writers = "person"`).
    let doctor_out = Command::new(BIN)
        .args([
            "--workspace",
            deployment.dir.path().to_str().unwrap(),
            "workspace",
            "doctor",
        ])
        .env("UMBEL_TEST_PERSON_SECRET", PAGE_SECRET)
        .stdin(Stdio::null())
        .output()
        .expect("running workspace doctor");
    let doctor_json: Value = serde_json::from_slice(&doctor_out.stdout).unwrap_or_else(|e| {
        panic!(
            "doctor stdout not json ({e}): {}",
            String::from_utf8_lossy(&doctor_out.stdout)
        )
    });
    let checks = doctor_json["data"]["checks"]
        .as_array()
        .or_else(|| doctor_json["error"]["details"]["checks"].as_array())
        .unwrap_or_else(|| panic!("no checks in doctor output: {doctor_json}"));
    let grants_check = checks
        .iter()
        .find(|c| c["id"] == "plugins.grants")
        .unwrap_or_else(|| panic!("no plugins.grants check: {doctor_json}"));
    assert_eq!(grants_check["status"], json!("pass"), "{grants_check}");

    // Broad unqualified scopes for BOTH Ada and Bo: host `writers = "person"` must enforce
    // separation on its own without per-space scope narrowing.
    let ada = deployment.login_token_for("ada", hosted::APP, SCOPES).await;
    let bo = deployment.login_token_for("bo", hosted::APP, SCOPES).await;

    // 2a. Ada captures three ideas in `ada`, affirms one via the hosted person page, leaves two
    //     seeds (one for decline, one for affirm in review2).
    let ada_captured = data(
        &client,
        &ada,
        "ideas-capture",
        json!({
            "space": "ada",
            "idempotencyKey": "ada-cap-1",
            "ideas": [
                { "statement": "Raised beds warm faster in early spring.", "type": "principle", "said": "person" },
                { "statement": "Straw mulch slows spring soil warming if laid too early.", "type": "principle", "said": "person" },
                { "statement": "Compost top-dressing feeds beds without disturbing soil layers.", "type": "principle", "said": "person" },
            ],
        }),
    )
    .await;
    let ada_affirmed_id = ada_captured["ideas"][0]["id"].as_str().unwrap().to_owned();
    let ada_seed_id = ada_captured["ideas"][1]["id"].as_str().unwrap().to_owned();
    let ada_seed2_id = ada_captured["ideas"][2]["id"].as_str().unwrap().to_owned();

    let ada_staged = data(
        &client,
        &ada,
        "afd-call",
        json!({
            "command": "ideas-review-stage",
            "input": {
                "space": "ada",
                "review": "new",
                "proposals": [
                    { "decide": "affirm", "idea": ada_affirmed_id, "version": 1, "reason": "Ada holds this." },
                ],
            },
        }),
    )
    .await;
    let ada_apply_input = json!({
        "space": "ada",
        "review": ada_staged["review"],
        "part": "*",
        "digest": ada_staged["digest"],
    });
    let prompt = asked(&apply_call(&client, &ada, &ada_apply_input, json!({})).await);
    approve_on_page(&deployment, &prompt, "ada").await;
    let applied = apply_call(&client, &ada, &ada_apply_input, accepted(&prompt.state)).await;
    let applied_res = result(&applied);
    assert_eq!(applied_res["success"], json!(true), "{applied}");
    assert_eq!(
        applied_res["data"]["applied"]["affirm"],
        json!(1),
        "{applied}"
    );
    assert_eq!(applied_res["data"]["level"], json!("verified"), "{applied}");

    // 2b. Bo captures two ideas in `bo`, affirms one via the hosted person page, leaves one seed.
    let bo_captured = data(
        &client,
        &bo,
        "ideas-capture",
        json!({
            "space": "bo",
            "idempotencyKey": "bo-cap-1",
            "ideas": [
                { "statement": "Drip irrigation cuts mildew on squash leaves.", "type": "principle", "said": "person" },
                { "statement": "Overhead watering at dusk invites powdery mildew.", "type": "principle", "said": "person" },
            ],
        }),
    )
    .await;
    let bo_affirmed_id = bo_captured["ideas"][0]["id"].as_str().unwrap().to_owned();
    let bo_seed_id = bo_captured["ideas"][1]["id"].as_str().unwrap().to_owned();

    let bo_staged = data(
        &client,
        &bo,
        "afd-call",
        json!({
            "command": "ideas-review-stage",
            "input": {
                "space": "bo",
                "review": "new",
                "proposals": [
                    { "decide": "affirm", "idea": bo_affirmed_id, "version": 1, "reason": "Bo holds this." },
                ],
            },
        }),
    )
    .await;
    let bo_apply_input = json!({
        "space": "bo",
        "review": bo_staged["review"],
        "part": "*",
        "digest": bo_staged["digest"],
    });
    let bo_prompt = asked(&apply_call(&client, &bo, &bo_apply_input, json!({})).await);
    approve_on_page(&deployment, &bo_prompt, "bo").await;
    let bo_applied = apply_call(&client, &bo, &bo_apply_input, accepted(&bo_prompt.state)).await;
    let bo_applied_res = result(&bo_applied);
    assert_eq!(bo_applied_res["success"], json!(true), "{bo_applied}");
    assert_eq!(
        bo_applied_res["data"]["applied"]["affirm"],
        json!(1),
        "{bo_applied}"
    );
    assert_eq!(
        bo_applied_res["data"]["level"],
        json!("verified"),
        "{bo_applied}"
    );

    // 3. Cross-person `ideas-ask`: both see each other's space, and `verifiedOnly: true` returns
    //    ONLY what the space's person affirmed.
    let bo_asks_ada_all = data(
        &client,
        &bo,
        "ideas-ask",
        json!({ "space": "ada", "question": "spring soil warming raised beds mulch" }),
    )
    .await;
    let all_ids: Vec<&str> = bo_asks_ada_all["ideas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert!(
        all_ids.contains(&ada_affirmed_id.as_str()),
        "{bo_asks_ada_all}"
    );
    assert!(all_ids.contains(&ada_seed_id.as_str()), "{bo_asks_ada_all}");
    let seed_attention: Vec<&str> = bo_asks_ada_all["attention"]["seeds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        seed_attention.contains(&ada_seed_id.as_str()),
        "{bo_asks_ada_all}"
    );

    let bo_asks_ada_verified = data(
        &client,
        &bo,
        "ideas-ask",
        json!({
            "space": "ada",
            "question": "spring soil warming raised beds mulch",
            "verifiedOnly": true,
        }),
    )
    .await;
    let verified_ids: Vec<&str> = bo_asks_ada_verified["ideas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        verified_ids,
        vec![ada_affirmed_id.as_str()],
        "{bo_asks_ada_verified}"
    );

    let ada_asks_bo_verified = data(
        &client,
        &ada,
        "ideas-ask",
        json!({
            "space": "bo",
            "question": "mildew watering squash irrigation",
            "verifiedOnly": true,
        }),
    )
    .await;
    let bo_verified_ids: Vec<&str> = ada_asks_bo_verified["ideas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        bo_verified_ids,
        vec![bo_affirmed_id.as_str()],
        "{ada_asks_bo_verified}"
    );
    assert!(
        !bo_verified_ids.contains(&bo_seed_id.as_str()),
        "{ada_asks_bo_verified}"
    );

    // 4a. Bo cannot capture or stage a new review in Ada's space (tested before Ada opens
    //     review2 so stage reaches `records_write` rather than a staged-elsewhere conflict).
    assert_forbidden_write(
        &call(
            &client,
            &bo,
            "ideas-capture",
            json!({
                "space": "ada",
                "idempotencyKey": "bo-intrude-1",
                "ideas": [{ "statement": "Bo should not write in Ada space.", "type": "principle", "said": "person" }],
            }),
        )
        .await,
    );
    assert_forbidden_write(
        &call(
            &client,
            &bo,
            "afd-call",
            json!({
                "command": "ideas-review-stage",
                "input": {
                    "space": "ada",
                    "review": "new",
                    "proposals": [{ "decide": "affirm", "idea": ada_seed_id, "version": 1, "reason": "Intrusion." }],
                },
            }),
        )
        .await,
    );

    // 4b. Ada stages a second review (decline seed + reword affirmed + affirm seed2) so we can
    //     verify Bo cannot unstage or apply it (and that rejected apply mutates nothing).
    let ada_review2 = data(
        &client,
        &ada,
        "afd-call",
        json!({
            "command": "ideas-review-stage",
            "input": {
                "space": "ada",
                "review": "new",
                "proposals": [
                    { "decide": "decline", "idea": ada_seed_id, "version": 1, "reason": "Too narrow." },
                    { "decide": "reword", "idea": ada_affirmed_id, "version": 1, "statement": "Raised beds warm earlier in spring than flat ground.", "reason": "Sharper." },
                    { "decide": "affirm", "idea": ada_seed2_id, "version": 1, "reason": "Core compost practice." },
                ],
            },
        }),
    )
    .await;
    let review2_id = ada_review2["review"].as_str().unwrap().to_owned();
    let review2_digest = ada_review2["digest"].as_str().unwrap().to_owned();
    let review2_proposal_id = ada_review2["proposals"][0].as_str().unwrap().to_owned();

    assert_forbidden_write(
        &call(
            &client,
            &bo,
            "afd-call",
            json!({
                "command": "ideas-review-unstage",
                "input": {
                    "space": "ada",
                    "review": review2_id,
                    "proposals": [review2_proposal_id],
                },
            }),
        )
        .await,
    );

    // 4c. Ada (whose subject `idp/ada` matches `principal.local_id`) cannot capture or stage in
    //     Bo's space — matching `local_id` over MCP is never operator.
    assert_forbidden_write(
        &call(
            &client,
            &ada,
            "ideas-capture",
            json!({
                "space": "bo",
                "idempotencyKey": "ada-intrude-1",
                "ideas": [{ "statement": "Ada should not write in Bo space.", "type": "principle", "said": "person" }],
            }),
        )
        .await,
    );
    assert_forbidden_write(
        &call(
            &client,
            &ada,
            "afd-call",
            json!({
                "command": "ideas-review-stage",
                "input": {
                    "space": "bo",
                    "review": "new",
                    "proposals": [{ "decide": "affirm", "idea": bo_seed_id, "version": 1, "reason": "Intrusion." }],
                },
            }),
        )
        .await,
    );

    // 4d. Bo tries `ideas-review-apply` on Ada's open review (containing a decline of an
    //     unaffirmed seed, a reword, and an affirm): even after confirming on the person page as
    //     `bo`, the handler fails with FORBIDDEN before the first mutation, leaving Ada's ideas,
    //     wordings and staged proposals completely unchanged.
    let bo_apply_ada = json!({
        "space": "ada",
        "review": review2_id,
        "part": "*",
        "digest": review2_digest,
    });
    let bo_ada_prompt = asked(&apply_call(&client, &bo, &bo_apply_ada, json!({})).await);
    approve_on_page(&deployment, &bo_ada_prompt, "bo").await;
    let bo_ada_applied =
        apply_call(&client, &bo, &bo_apply_ada, accepted(&bo_ada_prompt.state)).await;
    assert_forbidden_write(&bo_ada_applied);

    // Verify Ada's seed is still live, affirmed idea is still at version 1 with no orphaned
    // reword wording, seed2 is still a seed, and review2 is still open with the exact same digest
    // and 3 staged proposals.
    let seed_after = data(
        &client,
        &ada,
        "afd-call",
        json!({ "command": "ideas-open", "input": { "space": "ada", "id": ada_seed_id } }),
    )
    .await;
    assert_eq!(seed_after["state"], json!("live"), "{seed_after}");
    let affirmed_after = data(
        &client,
        &ada,
        "afd-call",
        json!({ "command": "ideas-open", "input": { "space": "ada", "id": ada_affirmed_id } }),
    )
    .await;
    assert_eq!(affirmed_after["version"], json!(1), "{affirmed_after}");
    assert_eq!(
        affirmed_after["history"].as_array().unwrap().len(),
        1,
        "{affirmed_after}"
    );
    let review2_after = data(
        &client,
        &ada,
        "afd-call",
        json!({ "command": "ideas-review-show", "input": { "space": "ada", "review": review2_id } }),
    )
    .await;
    assert_eq!(review2_after["state"], json!("open"), "{review2_after}");
    assert_eq!(
        review2_after["digest"],
        json!(review2_digest),
        "{review2_after}"
    );
    assert_eq!(
        review2_after["proposals"].as_array().unwrap().len(),
        3,
        "{review2_after}"
    );
    let seed2_after = data(
        &client,
        &ada,
        "afd-call",
        json!({ "command": "ideas-open", "input": { "space": "ada", "id": ada_seed2_id } }),
    )
    .await;
    assert_eq!(seed2_after["standing"], json!("seed"), "{seed2_after}");

    // 5. Omitting `space` on `ideas-capture` resolves to `default_space = "team"`, which is not
    //    in `ideas` `records_write.allow`, and fails cleanly with FORBIDDEN without writing.
    assert_forbidden_write(
        &call(
            &client,
            &ada,
            "ideas-capture",
            json!({
                "idempotencyKey": "ada-default-space",
                "ideas": [{ "statement": "Omitted space must not land in a personal space.", "type": "principle", "said": "person" }],
            }),
        )
        .await,
    );
    let ada_total = data(
        &client,
        &ada,
        "afd-call",
        json!({ "command": "ideas-find", "input": { "space": "ada" } }),
    )
    .await;
    assert_eq!(ada_total["total"], json!(3), "{ada_total}");
    let bo_total = data(
        &client,
        &bo,
        "afd-call",
        json!({ "command": "ideas-find", "input": { "space": "bo" } }),
    )
    .await;
    assert_eq!(bo_total["total"], json!(2), "{bo_total}");
}
