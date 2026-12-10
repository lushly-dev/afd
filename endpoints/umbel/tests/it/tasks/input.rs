//! Asking a person in a task (AFD `tasks` profile 1.1; D231), end to end over HTTP on the two
//! hosts of [`World`], which share one store file (in one OS process): Umbel advertises 1.1, a
//! confirmation's task waits `input_required` with its question in the shared store, the other
//! host answers it with `tasks/update`, a refusal says the command did not run, and a refused
//! approval or a question is shown, and answered, only by a caller who may act on the task's
//! input.
//!
//! A plugin's gated command (manifest version 8, D241) asks the same way: a compiled plugin's
//! confirmation is asked in its task and answered or declined, and its approval is refused at
//! once and kept, as an embedder's.
//!
//! A hosted mode holds `mcp.approvals` at `enforce` (a person is proved on the person page, never
//! through form elicitation), so an approval's task is refused at once rather than asked.
use super::*;
use afd::ApprovalPolicy;

/// `job-confirm` (an ordinary `confirm_prompt`) and `job-approve` (an approval policy), both
/// optional tasks: the gated commands an embedder registers.
fn gated(builder: HostBuilder) -> HostBuilder {
    builder
        .register_with_schema(
            job("job-confirm", Echo, TaskSupport::Optional)
                .with_confirm_prompt("Run the test job?"),
            schema(),
        )
        .register_with_schema(
            job("job-approve", Echo, TaskSupport::Optional).with_approval(ApprovalPolicy::Required),
            schema(),
        )
}

async fn gated_world() -> World {
    World::start_more("", "config_version = 10", gated).await
}

/// A client that declares the tasks extension and form elicitation, so a server may ask it.
fn asking() -> Value {
    json!({ "extensions": { EXTENSION: {} }, "elicitation": { "form": {} } })
}

/// `command` with no input through `afd-call` as a task, from a client that can be asked.
async fn call_asking(client: &Client, auth: &[(String, String)], command: &str) -> Reply {
    call_asking_with(client, auth, command, json!({})).await
}

/// [`call_asking`] with `input`.
async fn call_asking_with(
    client: &Client,
    auth: &[(String, String)],
    command: &str,
    input: Value,
) -> Reply {
    rpc_as(
        client,
        "tools/call",
        json!({ "name": "afd-call", "arguments": { "command": command, "input": input } }),
        asking(),
        auth,
    )
    .await
}

async fn get_asking(client: &Client, id: &str, auth: &[(String, String)]) -> Reply {
    rpc_as(client, "tasks/get", json!({ "taskId": id }), asking(), auth).await
}

/// Poll until the task asks, and return its body and its one question's key.
async fn asked(client: &Client, id: &str, auth: &[(String, String)]) -> (Value, String) {
    for _ in 0..3000 {
        let reply = get_asking(client, id, auth).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let body = reply.json();
        match body["result"]["status"].as_str() {
            Some("input_required") => {
                let requests = body["result"]["inputRequests"]
                    .as_object()
                    .unwrap_or_else(|| panic!("{body}"));
                assert_eq!(requests.len(), 1, "{body}");
                let key = requests.keys().next().unwrap().clone();
                return (body, key);
            }
            Some("working") => tokio::time::sleep(Duration::from_millis(10)).await,
            _ => panic!("the task finished without asking: {body}"),
        }
    }
    panic!("the task never asked");
}

/// Poll until the task finishes.
async fn finished(client: &Client, id: &str, auth: &[(String, String)]) -> Value {
    for _ in 0..3000 {
        let reply = get_asking(client, id, auth).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let body = reply.json();
        if !matches!(
            body["result"]["status"].as_str(),
            Some("working" | "input_required")
        ) {
            return body;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the task never finished");
}

async fn answer(
    client: &Client,
    id: &str,
    key: &str,
    response: Value,
    auth: &[(String, String)],
) -> Reply {
    rpc_as(
        client,
        "tasks/update",
        json!({ "taskId": id, "inputResponses": { key: response } }),
        asking(),
        auth,
    )
    .await
}

/// What a task's row keeps for asking, read from the file directly: whether its handler
/// started, and whether it holds an input snapshot, a question and an answer, and whether its
/// result is a refused approval.
#[derive(Debug, PartialEq, Eq)]
struct Kept {
    handler_started: Option<bool>,
    snapshot: bool,
    question: bool,
    answer: bool,
    approval_refusal: bool,
}

fn kept(dir: &std::path::Path, id: &str) -> Kept {
    let connection = rusqlite::Connection::open_with_flags(
        dir.join("state/shared/tasks.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    connection
        .query_row(
            "SELECT handler_started, input_snapshot IS NOT NULL, question IS NOT NULL, \
             answer IS NOT NULL, approval_refusal FROM tasks4 WHERE id = ?1",
            [id],
            |row| {
                Ok(Kept {
                    handler_started: row.get(0)?,
                    snapshot: row.get(1)?,
                    question: row.get(2)?,
                    answer: row.get(3)?,
                    approval_refusal: row.get(4)?,
                })
            },
        )
        .unwrap()
}

fn contract_tasks(result: &Value) -> Value {
    result["_meta"]["dev.afd/contract"]["profiles"]["tasks"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn umbel_advertises_tasks_at_1_1_since_its_store_keeps_input() {
    let world = World::start().await;
    let ada = bearer(&world.token("ada", "app"));
    // `server/discover`, the 2026-07-28 handshake.
    let discover = rpc(&world.a.client, "server/discover", json!({}), true, &ada).await;
    assert_eq!(discover.status, 200, "{}", discover.text);
    let body = discover.json();
    assert_eq!(
        contract_tasks(&body["result"]),
        json!({ "version": "1.1" }),
        "{body}"
    );
    // `initialize`, the 2025-11-25 one, on the other host.
    let token = world.token("ada", "app");
    let initialize = world
        .b
        .client
        .post_mcp(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test", "version": "0" },
                },
            }),
            Some(&token),
        )
        .await;
    assert_eq!(initialize.status, 200, "{}", initialize.text);
    let body = initialize.json();
    assert_eq!(
        contract_tasks(&body["result"]),
        json!({ "version": "1.1" }),
        "{body}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_confirmation_asked_in_a_task_on_one_host_is_answered_on_the_other_sharing_its_store() {
    let world = gated_world().await;
    let ada = bearer(&world.token("ada", "app"));
    let id = id_of(&call_asking(&world.a.client, &ada, "job-confirm").await);
    // The question is in the store: the other host serves it.
    let (body, key) = asked(&world.b.client, &id, &ada).await;
    assert_eq!(
        body["result"]["statusMessage"],
        json!("Waiting for confirmation of 'job-confirm'"),
        "{body}"
    );
    assert!(key.starts_with("confirm-"), "{key}");
    assert_eq!(
        body["result"]["inputRequests"][&key]["params"]["requestedSchema"]["required"],
        json!(["confirm"]),
        "{body}"
    );
    assert_eq!(
        kept(world.dir.path(), &id),
        Kept {
            handler_started: Some(false),
            snapshot: true,
            question: true,
            answer: false,
            approval_refusal: false,
        }
    );
    // Nothing ran before the answer.
    let accept = json!({ "action": "accept", "content": { "confirm": true } });
    let reply = answer(&world.b.client, &id, &key, accept.clone(), &ada).await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    assert!(reply.json()["error"].is_null(), "{}", reply.text);
    // The runner, on host a, finds the answer and runs the command.
    let done = finished(&world.a.client, &id, &ada).await;
    let result = task_result(&done);
    assert_eq!(result["success"], json!(true), "{result}");
    assert_eq!(result["data"]["task"], json!(true), "{result}");
    assert!(done["result"]["inputRequests"].is_null(), "{done}");
    // Finished, the task keeps no question or answer; its input goes with it (D231).
    assert_eq!(
        kept(world.dir.path(), &id),
        Kept {
            handler_started: Some(true),
            snapshot: true,
            question: false,
            answer: false,
            approval_refusal: false,
        }
    );
    // A late answer changes nothing.
    let late = answer(&world.a.client, &id, &key, accept, &ada).await;
    assert_eq!(late.status, 200, "{}", late.text);
    assert_eq!(
        task_result(&finished(&world.b.client, &id, &ada).await),
        result
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_declined_confirmation_finishes_the_task_without_running_it() {
    let world = gated_world().await;
    let ada = bearer(&world.token("ada", "app"));
    let id = id_of(&call_asking(&world.a.client, &ada, "job-confirm").await);
    let (_, key) = asked(&world.a.client, &id, &ada).await;
    // Someone else's answer is the one unknown-task answer, and records nothing.
    let bo = bearer(&world.token("bo", "app"));
    let stranger = answer(
        &world.b.client,
        &id,
        &key,
        json!({ "action": "accept", "content": { "confirm": true } }),
        &bo,
    )
    .await;
    assert_unknown(&stranger, "a stranger's answer");
    assert!(!kept(world.dir.path(), &id).answer);
    let reply = answer(
        &world.b.client,
        &id,
        &key,
        json!({ "action": "decline" }),
        &ada,
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    let done = finished(&world.b.client, &id, &ada).await;
    let result = task_result(&done);
    assert_eq!(result["success"], json!(false), "{result}");
    assert_eq!(
        result["error"]["code"],
        json!("CONFIRMATION_DECLINED"),
        "{result}"
    );
    assert!(
        result["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("The command did not run"),
        "{result}"
    );
    assert_eq!(
        result["error"]["recovery"]["kind"],
        json!("stop"),
        "{result}"
    );
    assert_eq!(
        kept(world.dir.path(), &id),
        Kept {
            handler_started: Some(false),
            snapshot: true,
            question: false,
            answer: false,
            approval_refusal: false,
        }
    );
}

/// A token of ada's for `app` that may approve as well as read and write.
fn approver(world: &World) -> Vec<(String, String)> {
    bearer(
        &world
            .builder("ada", "app")
            .scopes(["umbel:read", "umbel:write", "umbel:approve"])
            .sign(),
    )
}

/// A caller who may not read the task's input is refused, on either host, without the
/// task's result; a stranger finds no task.
async fn refused_to_all_but_approvers(world: &World, id: &str) {
    let writer = bearer(&world.token("ada", "app"));
    let bo = bearer(&world.token("bo", "app"));
    for host in [&world.a, &world.b] {
        let reply = get_asking(&host.client, id, &writer).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        assert!(reply.json()["result"].is_null(), "{}", reply.text);
        assert!(!reply.json()["error"].is_null(), "{}", reply.text);
        assert!(!reply.text.contains("APPROVAL_REQUIRED"), "{}", reply.text);
        assert_unknown(&get_asking(&host.client, id, &bo).await, "a stranger");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_refused_at_once_is_kept_for_those_who_may_read_the_task_s_input_alone() {
    // `mcp.approvals = "enforce"`, the only value a hosted mode takes: a held call is refused,
    // as inline.
    let world = gated_world().await;
    let ada = approver(&world);
    let id = id_of(
        &call_asking_with(
            &world.a.client,
            &ada,
            "job-approve",
            json!({ "space": "main" }),
        )
        .await,
    );
    let done = finished(&world.b.client, &id, &ada).await;
    let result = task_result(&done);
    assert_eq!(result["success"], json!(false), "{result}");
    assert_eq!(
        result["error"]["code"],
        json!("APPROVAL_REQUIRED"),
        "{result}"
    );
    // Its words say the command never ran (it was refused before its handler started).
    let message = result["error"]["message"].as_str().unwrap();
    assert!(message.starts_with("The command did not run"), "{result}");
    assert!(
        !result["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("may have made"),
        "{result}"
    );
    // The refusal keeps the input it is read against, and no question or answer.
    assert_eq!(
        kept(world.dir.path(), &id),
        Kept {
            handler_started: Some(false),
            snapshot: true,
            question: false,
            answer: false,
            approval_refusal: true,
        }
    );
    refused_to_all_but_approvers(&world, &id).await;
    // A caller who may approve, but in another space, and reads the task's space: the command
    // check passes them (they could run it in `alpha`), so only the check on the snapshot, whose
    // space is `main`, refuses them.
    let elsewhere = approver_in_alpha(&world);
    let inline = call(
        &world.a.client,
        &elsewhere,
        "job-approve",
        json!({ "space": "alpha" }),
        false,
    )
    .await;
    assert_eq!(
        inline.json()["result"]["structuredContent"]["error"]["code"],
        json!("APPROVAL_REQUIRED"),
        "the command is theirs to run in alpha: {}",
        inline.text
    );
    for host in [&world.a, &world.b] {
        assert_refused_on_the_input(&get_asking(&host.client, &id, &elsewhere).await);
    }
    // The approver still reads it.
    assert_eq!(
        task_result(&finished(&world.a.client, &id, &approver(&world)).await),
        result
    );
}

/// A token of ada's for `app` that reads every space and may approve and write only in `alpha`.
fn approver_in_alpha(world: &World) -> Vec<(String, String)> {
    bearer(
        &world
            .builder("ada", "app")
            .scopes(["umbel:read", "umbel:write", "umbel:approve:alpha"])
            .sign(),
    )
}

/// A `tasks/*` reply refused by the check on the task's input: `INSUFFICIENT_SCOPE`, neither the
/// unknown-task answer nor the task's result.
fn assert_refused_on_the_input(reply: &Reply) {
    assert_eq!(reply.status, 200, "{}", reply.text);
    assert_ne!(reply.text.trim(), UNKNOWN, "hidden, not refused");
    let body = reply.json();
    assert!(body["result"].is_null(), "{}", reply.text);
    assert!(
        reply.text.contains("INSUFFICIENT_SCOPE"),
        "refused for another reason: {}",
        reply.text
    );
    assert!(!reply.text.contains("APPROVAL_REQUIRED"), "{}", reply.text);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_is_answered_only_by_a_caller_who_may_run_the_command_on_its_input() {
    let world = gated_world().await;
    let ada = bearer(&world.token("ada", "app"));
    let id = id_of(
        &call_asking_with(
            &world.a.client,
            &ada,
            "job-confirm",
            json!({ "space": "main" }),
        )
        .await,
    );
    let (_, key) = asked(&world.a.client, &id, &ada).await;
    // Ada again, reading every space but writing only in `alpha`: the command is hers to run
    // there, so only the check on the snapshot, in `main`, refuses her.
    let elsewhere = bearer(
        &world
            .builder("ada", "app")
            .scopes(["umbel:read", "umbel:write:alpha"])
            .sign(),
    );
    let accept = json!({ "action": "accept", "content": { "confirm": true } });
    for host in [&world.a, &world.b] {
        assert_refused_on_the_input(&get_asking(&host.client, &id, &elsewhere).await);
        assert_refused_on_the_input(
            &answer(&host.client, &id, &key, accept.clone(), &elsewhere).await,
        );
    }
    // Her answer is not recorded, and the task still asks.
    assert_eq!(
        kept(world.dir.path(), &id),
        Kept {
            handler_started: Some(false),
            snapshot: true,
            question: true,
            answer: false,
            approval_refusal: false,
        }
    );
    let body = get_asking(&world.b.client, &id, &ada).await.json();
    assert_eq!(body["result"]["status"], json!("input_required"), "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unanswered_confirmation_keeps_its_reason_and_says_the_command_did_not_run() {
    let world = gated_world().await;
    // A token that outlasts the question's ten minutes, so the question, not the token, ends it.
    let ada = bearer(&world.builder("ada", "app").lifetime(3_600).sign());
    let id = id_of(&call_asking(&world.a.client, &ada, "job-confirm").await);
    let (body, key) = asked(&world.a.client, &id, &ada).await;
    let expires = body["result"]["inputRequests"][&key]["params"].clone();
    // No one answers for ten minutes, while the runner renews its lease each second. Ten
    // minutes of renewals stand in as one: the lease is moved past the form timeout in the file,
    // so the runner's own reads of the store never find it run out when the clock jumps. Past
    // the timeout the runner finishes the task, and only then is it polled.
    let timeout = afd::server::DEFAULT_TASK_FORM_TIMEOUT_MS as i64;
    rusqlite::Connection::open(world.dir.path().join("state/shared/tasks.sqlite3"))
        .unwrap()
        .execute(
            "UPDATE tasks4 SET lease_until_ms = lease_until_ms + ?1 WHERE id = ?2",
            rusqlite::params![timeout + 1_000, id],
        )
        .unwrap();
    world.clock.advance(timeout + 1_000);
    eventually(|| stored(world.dir.path(), &id).0 == "completed").await;
    let done = finished(&world.b.client, &id, &ada).await;
    let result = task_result(&done);
    assert_eq!(
        result["error"]["code"],
        json!("CONFIRMATION_REQUIRED"),
        "{result} ({expires})"
    );
    assert_eq!(
        result["error"]["details"],
        json!({ "reason": "unanswered" }),
        "{result}"
    );
    assert_eq!(result["error"]["retryable"], json!(false), "{result}");
    assert_eq!(
        result["error"]["recovery"]["kind"],
        json!("external"),
        "{result}"
    );
    assert!(
        result["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("The command did not run"),
        "{result}"
    );
    assert!(
        result["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("once the person is ready"),
        "{result}"
    );
    assert_eq!(kept(world.dir.path(), &id).handler_started, Some(false));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_waiting_for_its_answer_keeps_its_lease_past_a_lease_s_length() {
    let world = gated_world().await;
    let ada = bearer(&world.token("ada", "app"));
    let dir = world.dir.path();
    let id = id_of(&call_asking(&world.a.client, &ada, "job-confirm").await);
    let (_, key) = asked(&world.b.client, &id, &ada).await;
    // Three steps, each just under the 10-second lease (so it never lapses between renewals,
    // which come once a second of it has passed), 27 seconds in all, well past one lease: the
    // runner renews it through Umbel's store while the question is open, and the other host
    // still finds the task asking.
    for _ in 0..3 {
        world.clock.advance(8_999);
        let now = afd::Clock::now(&world.clock);
        eventually(|| stored(dir, &id).1 == Some(now + 10_000)).await;
        let body = get_asking(&world.b.client, &id, &ada).await.json();
        assert_eq!(body["result"]["status"], json!("input_required"), "{body}");
    }
    // Answered then, it runs and completes.
    let accept = json!({ "action": "accept", "content": { "confirm": true } });
    let reply = answer(&world.b.client, &id, &key, accept, &ada).await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    assert!(reply.json()["error"].is_null(), "{}", reply.text);
    let result = task_result(&finished(&world.a.client, &id, &ada).await);
    assert_eq!(result["success"], json!(true), "{result}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_that_asks_nothing_keeps_no_input() {
    let world = gated_world().await;
    let ada = bearer(&world.token("ada", "app"));
    let id = id_of(
        &call(
            &world.a.client,
            &ada,
            "job-wait",
            json!({ "space": "main" }),
            true,
        )
        .await,
    );
    eventually(|| world.gate.started.load(Ordering::SeqCst) == 1).await;
    let running = kept(world.dir.path(), &id);
    assert!(!running.snapshot, "{running:?}");
    assert!(!running.question, "{running:?}");
    world.gate.release.store(true, Ordering::SeqCst);
    let done = task_result(&settled(&world.b.client, &id, &ada).await);
    assert_eq!(done["success"], json!(true), "{done}");
    let after = kept(world.dir.path(), &id);
    assert!(
        !after.snapshot && !after.question && !after.answer,
        "{after:?}"
    );
    assert!(!after.approval_refusal, "{after:?}");
}

// ─── A plugin's gated task (manifest version 8, D241) ────────────────────────────────────────

const ASKER: &str = r#"manifest_version = 9
protocol = 1

[plugin]
id = "asker"
title = "Asker"
version = "0.1.0"
description = "A plugin whose gated commands may run as tasks that ask their person."
kind = "compiled"
domains = ["asker"]

[[commands]]
name = "asker-confirm"
description = "Echo a note once the person confirms."
effects = ["plugin-state"]
input_schema = { type = "object", properties = { space = { type = "string" }, note = { type = "string" } }, additionalProperties = false }
confirm_prompt = "Run the asker's job?"
task = "optional"

[[commands]]
name = "asker-approve"
description = "Echo a note once an approver approves."
effects = ["plugin-state"]
input_schema = { type = "object", properties = { space = { type = "string" }, note = { type = "string" } }, additionalProperties = false }
approval = "required"
task = "optional"
"#;

/// The `asker` plugin: its two gated commands echo their note.
struct Asker;

impl Plugin for Asker {
    fn manifest(&self) -> &'static str {
        ASKER
    }

    fn handle(&self, _name: &str, input: Value, _cx: &mut Cx) -> Outcome {
        umbel_sdk::success(json!({ "note": input["note"] }))
    }
}

/// Two hosts with the tasker workspace's plugins and `asker` enabled and compiled in.
async fn asker_world() -> World {
    World::start_plugins(
        "[plugins]\nenabled = [\"tasker\", \"piper\", \"asker\"]\n\n[plugins.tasker.grants.index_write]\nallow = [\"main\"]\n",
        "",
        "config_version = 10",
        |builder| builder.with_compiled(umbel::plugins::sdk(Asker)),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plugin_s_confirmation_is_asked_in_its_task_and_runs_once_confirmed() {
    let world = asker_world().await;
    let ada = bearer(&world.token("ada", "app"));
    // The server asks: it advertises `tasks` 1.1, and the command may be a task.
    let discover = rpc(&world.a.client, "server/discover", json!({}), true, &ada).await;
    assert_eq!(
        contract_tasks(&discover.json()["result"]),
        json!({ "version": "1.1" }),
        "{}",
        discover.text
    );
    let detail = inline(
        &rpc(
            &world.a.client,
            "tools/call",
            json!({ "name": "afd-detail", "arguments": { "command": ["asker-confirm"] } }),
            true,
            &ada,
        )
        .await,
    );
    assert_eq!(detail["data"][0]["task"], json!("optional"), "{detail}");
    let id = id_of(
        &call_asking_with(
            &world.a.client,
            &ada,
            "asker-confirm",
            json!({ "note": "Signed off" }),
        )
        .await,
    );
    let (body, key) = asked(&world.b.client, &id, &ada).await;
    assert_eq!(
        body["result"]["statusMessage"],
        json!("Waiting for confirmation of 'asker-confirm'"),
        "{body}"
    );
    assert!(key.starts_with("confirm-"), "{key}");
    assert_eq!(
        body["result"]["inputRequests"][&key]["params"]["message"],
        json!("Run the asker's job?"),
        "{body}"
    );
    assert!(kept(world.dir.path(), &id).question);
    let accept = json!({ "action": "accept", "content": { "confirm": true } });
    let reply = answer(&world.b.client, &id, &key, accept, &ada).await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    assert!(reply.json()["error"].is_null(), "{}", reply.text);
    let result = task_result(&finished(&world.a.client, &id, &ada).await);
    assert_eq!(result["success"], json!(true), "{result}");
    assert_eq!(result["data"]["note"], json!("Signed off"), "{result}");
    assert_eq!(
        kept(world.dir.path(), &id).handler_started,
        Some(true),
        "the plugin's handler ran"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plugin_s_declined_confirmation_finishes_its_task_without_running_it() {
    let world = asker_world().await;
    let ada = bearer(&world.token("ada", "app"));
    let id = id_of(
        &call_asking_with(
            &world.a.client,
            &ada,
            "asker-confirm",
            json!({ "note": "Not signed off" }),
        )
        .await,
    );
    let (_, key) = asked(&world.a.client, &id, &ada).await;
    let reply = answer(
        &world.b.client,
        &id,
        &key,
        json!({ "action": "decline" }),
        &ada,
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    let result = task_result(&finished(&world.b.client, &id, &ada).await);
    assert_eq!(result["success"], json!(false), "{result}");
    assert_eq!(
        result["error"]["code"],
        json!("CONFIRMATION_DECLINED"),
        "{result}"
    );
    assert!(
        result["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("The command did not run"),
        "{result}"
    );
    assert_eq!(kept(world.dir.path(), &id).handler_started, Some(false));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plugin_s_approval_task_is_refused_at_once_and_kept_as_an_embedder_s() {
    let world = asker_world().await;
    let ada = approver(&world);
    let id = id_of(
        &call_asking_with(
            &world.a.client,
            &ada,
            "asker-approve",
            json!({ "space": "main", "note": "Refund" }),
        )
        .await,
    );
    let result = task_result(&finished(&world.b.client, &id, &ada).await);
    assert_eq!(result["success"], json!(false), "{result}");
    assert_eq!(
        result["error"]["code"],
        json!("APPROVAL_REQUIRED"),
        "{result}"
    );
    assert!(
        result["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("The command did not run"),
        "{result}"
    );
    assert_eq!(
        kept(world.dir.path(), &id),
        Kept {
            handler_started: Some(false),
            snapshot: true,
            question: false,
            answer: false,
            approval_refusal: true,
        }
    );
}
