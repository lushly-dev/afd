//! Section 14's points 6 (tasks) and 7 (usage), on the deployment of [`crate::support::hosted`].
//!
//! The first-party commands finish too quickly to be caught mid-run, so the lost task and the
//! expired one are `hold-wait`'s, the test build's long job (`umbel::testkit::hold`): it calls the
//! host every 20 milliseconds, as a batch does, until its time is up or the host refuses.
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{Value, json};

use crate::support::hosted::{self, Deployment, PUBLIC_URL, rpc};
use crate::support::net::{Client, Reply};

/// The one answer for a task that is not the caller's, has gone, or never was.
const UNKNOWN: &str =
    r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Task not found"}}"#;

/// Every MCP request a test sends, by principal, method and tool, so the usage store can be held
/// to exactly one record each.
#[derive(Default)]
struct Sent {
    log: Mutex<Vec<(String, String, String)>>,
    principals: Mutex<HashMap<String, String>>,
}

impl Sent {
    /// Name `token`'s principal, as usage records it.
    fn knows(&self, token: &str, principal: &str) {
        self.principals
            .lock()
            .unwrap()
            .insert(token.to_owned(), principal.to_owned());
    }

    fn note(&self, token: &str, method: &str, tool: &str) {
        let principal = self.principals.lock().unwrap()[token].clone();
        self.log
            .lock()
            .unwrap()
            .push((principal, method.to_owned(), tool.to_owned()));
    }

    /// `tools/call` of `tool` with `arguments`, as a task when `task`.
    async fn call(
        &self,
        client: &Client,
        token: &str,
        tool: &str,
        arguments: Value,
        task: bool,
    ) -> Reply {
        self.note(token, "tools/call", tool);
        let params = json!({ "name": tool, "arguments": arguments, "_meta": hosted::meta(task) });
        rpc(client, Some(token), "tools/call", Some(tool), params).await
    }

    /// `tasks/get` of another principal's task `id`: unknown to the caller, so its usage record
    /// names no task.
    async fn get_foreign(&self, client: &Client, token: &str, id: &str) -> Reply {
        self.note(token, "tasks/get", "");
        let params = json!({ "taskId": id, "_meta": hosted::meta(true) });
        rpc(client, Some(token), "tasks/get", Some(id), params).await
    }

    /// `tasks/get` of `id`.
    async fn get(&self, client: &Client, token: &str, id: &str) -> Reply {
        self.note(token, "tasks/get", id);
        let params = json!({ "taskId": id, "_meta": hosted::meta(true) });
        rpc(client, Some(token), "tasks/get", Some(id), params).await
    }

    /// Poll `id` until it leaves `working` (bounded: `seconds`), and its final answer.
    async fn settled(&self, client: &Client, token: &str, id: &str, seconds: u64) -> Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(seconds);
        loop {
            let reply = self.get(client, token, id).await;
            assert_eq!(reply.status, 200, "{}", reply.text);
            let body = reply.json();
            if body["result"]["status"] != json!("working") {
                return body;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "still working: {body}"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn count(&self) -> usize {
        self.log.lock().unwrap().len()
    }

    /// What was sent, sorted.
    fn expected(&self) -> Vec<(String, String, String)> {
        let mut sent = self.log.lock().unwrap().clone();
        sent.sort();
        sent
    }
}

/// The `CreateTaskResult` of a call that became a task: its id.
fn task_id(reply: &Reply) -> String {
    assert_eq!(reply.status, 200, "{}", reply.text);
    let result = reply.json()["result"].clone();
    assert_eq!(result["resultType"], json!("task"), "{}", reply.text);
    result["taskId"].as_str().unwrap().to_owned()
}

/// The `CommandResult` a completed task holds.
fn task_result(body: &Value) -> Value {
    assert_eq!(body["result"]["status"], json!("completed"), "{body}");
    body["result"]["result"]["structuredContent"].clone()
}

/// The usage store's records, oldest first.
fn stored(dir: &Path) -> Vec<Value> {
    let path = dir.join("state/usage/usage.sqlite3");
    let Ok(connection) =
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return Vec::new();
    };
    let Ok(mut statement) = connection.prepare("SELECT record FROM usage ORDER BY seq") else {
        return Vec::new();
    };
    statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(|record| serde_json::from_str(&record.unwrap()).unwrap())
        .collect()
}

/// Wait until the usage store holds `n` records (bounded: thirty seconds), and no more.
async fn settle(dir: &Path, n: usize) -> Vec<Value> {
    for _ in 0..600 {
        let records = stored(dir);
        if records.len() >= n {
            assert_eq!(records.len(), n, "{records:#?}");
            return records;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the store never held {n} records: {:#?}", stored(dir));
}

// ─── 6. Tasks; 7. usage ──────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tasks_through_the_balancer_and_one_usage_record_per_request() {
    let mut deployment = Deployment::start("", &super::documents()).await;
    let client = deployment.client();
    let sent = Sent::default();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    sent.knows(&ada, "human:idp/ada");
    sent.knows(&bo, "human:idp/bo");

    // `knowledge-refresh` as a task, polled through the balancer, completes.
    let refresh = task_id(
        &sent
            .call(
                &client,
                &ada,
                "knowledge-refresh",
                json!({ "space": "alpha" }),
                true,
            )
            .await,
    );
    let done = sent.settled(&client, &ada, &refresh, 60).await;
    // Since #3401 `sources-sync` carries no content label when returning only counts and readable
    // ids, so `knowledge-refresh` as a task completes with both steps' counts.
    let kept = task_result(&done);
    assert_eq!(kept["success"], json!(true), "{done}");
    let steps = kept["data"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 2, "{done}");
    assert_eq!(steps[0]["command"], json!("sources-sync"), "{done}");
    assert_eq!(steps[0]["data"]["totals"]["added"], json!(3), "{done}");
    assert_eq!(steps[0]["data"]["remaining"], json!(false), "{done}");
    assert_eq!(steps[1]["command"], json!("knowledge-index"), "{done}");
    assert_eq!(steps[1]["data"]["documents"]["indexed"], json!(3), "{done}");
    assert_eq!(steps[1]["data"]["remaining"], json!(false), "{done}");
    let search = hosted::result(
        &sent
            .call(
                &client,
                &ada,
                "knowledge-search",
                json!({ "space": "alpha", "query": "rollout" }),
                false,
            )
            .await
            .json(),
    );
    assert_eq!(
        search["data"]["count"],
        json!(3),
        "the refresh synced and indexed ada's three: {search}"
    );
    // `knowledge-index`, as a task through the balancer too, completes with its counts: nothing
    // left to index after the refresh.
    let index = task_id(
        &sent
            .call(
                &client,
                &ada,
                "knowledge-index",
                json!({ "space": "alpha" }),
                true,
            )
            .await,
    );
    let indexed = sent.settled(&client, &ada, &index, 60).await;
    let index_result = task_result(&indexed);
    assert_eq!(index_result["success"], json!(true), "{indexed}");
    let counts = &index_result["data"];
    assert_eq!(counts["documents"]["indexed"], json!(0), "{indexed}");
    assert_eq!(counts["remaining"], json!(false), "{indexed}");
    assert_eq!(counts["fromRev"], counts["toRev"], "{indexed}");
    // bo's `tasks/get` of ada's task answers as unknown, through either process.
    for _ in 0..2 {
        let reply = sent.get_foreign(&client, &bo, &refresh).await;
        assert_eq!(reply.text.trim(), UNKNOWN);
    }

    // 7. Each call and poll so far has one usage record, and bo's `usage-list` shows only his.
    reconcile(deployment.dir.path(), &sent).await;
    let listed = hosted::result(
        &sent
            .call(&client, &bo, "usage-list", json!({ "limit": 100 }), false)
            .await
            .json(),
    );
    assert_eq!(listed["success"], json!(true), "{listed}");
    let mine = listed["data"]["records"].as_array().unwrap();
    assert_eq!(mine.len(), 2, "bo's two polls: {listed}");
    assert!(
        mine.iter().all(|r| r["principal"] == json!("human:idp/bo")),
        "{listed}"
    );
    let text = listed.to_string();
    assert!(!text.contains("idp/ada"), "{text}");

    // Killing the process running a task gives `TASK_LOST`, once its lease runs out (10 s).
    deployment.balancer.next_to(0);
    let held = task_id(
        &sent
            .call(
                &client,
                &ada,
                "hold-wait",
                json!({ "space": "alpha", "ms": 120_000 }),
                true,
            )
            .await,
    );
    let survivor = deployment.direct(1);
    let working = sent.get(&survivor, &ada, &held).await.json();
    assert_eq!(working["result"]["status"], json!("working"), "{working}");
    // Every request so far is recorded before process 0 is killed.
    reconcile(deployment.dir.path(), &sent).await;
    deployment.servers[0].kill();
    deployment.balancer.drop_backend(0);
    let lost = sent.settled(&client, &ada, &held, 40).await;
    let result = task_result(&lost);
    assert_eq!(result["error"]["code"], json!("TASK_LOST"), "{result}");

    // A task whose token expires gives `TASK_TOKEN_EXPIRED`: a token of ada's, for the same
    // client, that lives three seconds.
    let short = deployment
        .kit
        .authorization_server()
        .access_token(PUBLIC_URL)
        .subject("ada")
        .client_id(hosted::APP)
        .scope_text(hosted::ALL_SCOPES)
        .lifetime(3)
        .sign();
    sent.knows(&short, "human:idp/ada");
    let expiring = task_id(
        &sent
            .call(
                &client,
                &short,
                "hold-wait",
                json!({ "space": "alpha", "ms": 120_000 }),
                true,
            )
            .await,
    );
    // Polled with a later token of the same principal and client.
    let expired = sent.settled(&client, &ada, &expiring, 30).await;
    let result = task_result(&expired);
    assert_eq!(
        result["error"]["code"],
        json!("TASK_TOKEN_EXPIRED"),
        "{result}"
    );
    // And every request through the last one has exactly its record.
    reconcile(deployment.dir.path(), &sent).await;
}

/// Epic #2497 (`umbel-task-document-access`): across two independent `umbel-first-party serve
/// --http` OS processes sharing `state/shared/tasks.sqlite3`, a caller who keeps space access
/// but loses claim group `eng` finds both a working task and a finished `knowledge-index` task
/// unknown on every `tasks/*` method on either process, while a refreshed token retaining `eng`
/// reads both as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_is_unknown_across_two_os_processes_once_a_claim_group_is_lost() {
    let deployment = Deployment::start("", &super::documents()).await;
    let first = deployment.direct(0);
    let second = deployment.direct(1);
    let with_eng = deployment
        .kit
        .authorization_server()
        .access_token(PUBLIC_URL)
        .subject("ada")
        .client_id(hosted::APP)
        .scope_text(hosted::ALL_SCOPES)
        .claim("groups", json!(["eng"]))
        .sign();
    let lost_eng = deployment
        .kit
        .authorization_server()
        .access_token(PUBLIC_URL)
        .subject("ada")
        .client_id(hosted::APP)
        .scope_text(hosted::ALL_SCOPES)
        .claim("groups", json!([]))
        .sign();
    let kept_eng = deployment
        .kit
        .authorization_server()
        .access_token(PUBLIC_URL)
        .subject("ada")
        .client_id(hosted::APP)
        .scope_text(hosted::ALL_SCOPES)
        .claim("groups", json!(["eng"]))
        .sign();

    async fn call_task(client: &Client, token: &str, tool: &str, arguments: Value) -> Reply {
        let params = json!({ "name": tool, "arguments": arguments, "_meta": hosted::meta(true) });
        rpc(client, Some(token), "tools/call", Some(tool), params).await
    }
    async fn task_rpc(client: &Client, token: &str, method: &str, id: &str) -> Reply {
        let mut params = json!({ "taskId": id, "_meta": hosted::meta(true) });
        if method == "tasks/update" {
            params["inputResponses"] = json!({});
        }
        rpc(client, Some(token), method, Some(id), params).await
    }

    // Start a finished `knowledge-index` task and a working `hold-wait` task on OS process 0.
    let indexed_id = task_id(
        &call_task(
            &first,
            &with_eng,
            "knowledge-index",
            json!({ "space": "alpha" }),
        )
        .await,
    );
    let sent = Sent::default();
    sent.knows(&kept_eng, "human:idp/ada");
    let settled_index = sent.settled(&second, &kept_eng, &indexed_id, 60).await;
    assert_eq!(
        task_result(&settled_index)["success"],
        json!(true),
        "{settled_index}"
    );

    let working_id = task_id(
        &call_task(
            &first,
            &with_eng,
            "hold-wait",
            json!({ "space": "alpha", "ms": 120_000 }),
        )
        .await,
    );
    let check_working = task_rpc(&second, &kept_eng, "tasks/get", &working_id)
        .await
        .json();
    assert_eq!(
        check_working["result"]["status"],
        json!("working"),
        "{check_working}"
    );

    // Without claim group `eng`, BOTH real OS processes answer every method on both tasks byte
    // for byte as unknown, and `tasks/cancel` does not cancel the working task.
    for (proc_idx, proc_client) in [(0, &first), (1, &second)] {
        for task in [&working_id, &indexed_id] {
            for method in ["tasks/get", "tasks/update", "tasks/cancel"] {
                let reply = task_rpc(proc_client, &lost_eng, method, task).await;
                assert_eq!(
                    reply.status, 200,
                    "proc {proc_idx} {method}: {}",
                    reply.text
                );
                assert_eq!(
                    reply.text.trim(),
                    UNKNOWN,
                    "proc {proc_idx} {method} must hide task {task}"
                );
            }
        }
    }

    // With a refreshed token retaining `eng`, both real OS processes still see `hold-wait`
    // working (un-cancelled) and read the finished `knowledge-index` task.
    for proc_client in [&first, &second] {
        let working = task_rpc(proc_client, &kept_eng, "tasks/get", &working_id)
            .await
            .json();
        assert_eq!(working["result"]["status"], json!("working"), "{working}");
        let done = task_rpc(proc_client, &kept_eng, "tasks/get", &indexed_id)
            .await
            .json();
        assert_eq!(task_result(&done)["success"], json!(true), "{done}");
    }

    // Cancelling through OS process 1 with `eng` stops the task running on OS process 0.
    let cancelled = task_rpc(&second, &kept_eng, "tasks/cancel", &working_id).await;
    assert_eq!(cancelled.status, 200, "{}", cancelled.text);
    assert!(cancelled.json()["error"].is_null(), "{}", cancelled.text);
    let final_state = sent.settled(&first, &kept_eng, &working_id, 30).await;
    assert_eq!(
        final_state["result"]["status"],
        json!("cancelled"),
        "{final_state}"
    );
}

/// Wait until the usage store holds a record for every request sent, and hold it to exactly one
/// each: the same principal, method, and tool (for `tools/call`) or task (for `tasks/get`).
async fn reconcile(dir: &Path, sent: &Sent) {
    let records = settle(dir, sent.count()).await;
    let mut stored: Vec<(String, String, String)> = records
        .iter()
        .map(|r| {
            let method = r["method"].as_str().unwrap().to_owned();
            let key = match method.as_str() {
                "tools/call" => r["tool"].as_str().unwrap_or_default().to_owned(),
                "tasks/get" => match r.get("task") {
                    Some(Value::Null) => String::new(),
                    Some(Value::String(task)) if !task.is_empty() => task.clone(),
                    other => panic!("a poll's task is a task id or null, not {other:?}"),
                },
                _ => String::new(),
            };
            (
                r["principal"].as_str().unwrap_or_default().to_owned(),
                method,
                key,
            )
        })
        .collect();
    stored.sort();
    assert_eq!(
        stored,
        sent.expected(),
        "one record per request: {records:#?}"
    );
}
