//! A local workspace's ideas events from before #3296's fix, after a move to a hosted mode
//! (#3415; phase 5 section 4.6, owner decision 16). Before the fix the plugin gate left a lane
//! writer's event the plugin's access, which ideas never supplies, so every ideas event was
//! `["space"]`, event version 3, and its journal entry carried no access the host set. The
//! workspace is used locally first, as `human:ada`, its ideas events are put back in that form,
//! in the stream and in the journal, and it moves to `auth.mode = "oauth"` with `human:ada` as
//! `human:idp/ada`'s legacy principal. bo neither lists nor counts any of ada's earlier plugin
//! events, before and after a rebuild from the journal, and reads his own new one; ada still reads
//! hers. The rule cannot tell an earlier plugin line of a lane writer from another's, so the
//! sync's earlier events are ada's too (#3415's amendments, item 4).
use std::path::Path;

use serde_json::{Value, json};

use super::{IDEA, deployment, first_id, ok};
use crate::support::balancer::Balancer;
use crate::support::binary::run_in;
use crate::support::hosted::Server;
use crate::support::net::Client;

/// Rewrite each JSON line of `path` that `change` changes: how many lines `change` counted.
fn rewrite(path: &Path, change: &dyn Fn(&mut Value) -> bool) -> usize {
    let Ok(text) = std::fs::read_to_string(path) else {
        return 0;
    };
    let mut changed = 0;
    let lines: Vec<String> = text
        .lines()
        .map(|line| {
            let Ok(mut value) = serde_json::from_str::<Value>(line) else {
                return line.to_owned();
            };
            let before = value.clone();
            if change(&mut value) {
                changed += 1;
            }
            if value == before {
                line.to_owned()
            } else {
                value.to_string()
            }
        })
        .collect();
    std::fs::write(path, lines.join("\n") + "\n").unwrap();
    changed
}

fn is_ideas(value: &Value) -> bool {
    value["command"]
        .as_str()
        .is_some_and(|command| command.starts_with("ideas-"))
}

/// A journal entry as the code before #3296's fix wrote it: event version 3, and for an ideas
/// entry no access in the provenance (ideas supplies none, and the gate set none). Counts the
/// ideas entries.
fn journaled_before_the_fix(entry: &mut Value) -> bool {
    let metadata = &mut entry["result"]["metadata"];
    if metadata.get("dev.umbel/event-version").is_none() {
        return false;
    }
    metadata["dev.umbel/event-version"] = json!(3);
    if !is_ideas(entry) {
        return false;
    }
    let metadata = &mut entry["result"]["metadata"];
    if let Some(provenance) = metadata
        .get_mut("dev.umbel/provenance")
        .and_then(Value::as_object_mut)
    {
        provenance.remove("access");
    }
    true
}

/// An event line as that code projected it: version 3, and an ideas event readable by the space.
/// Counts the ideas events.
fn projected_before_the_fix(event: &mut Value) -> bool {
    event["version"] = json!(3);
    if !is_ideas(event) {
        return false;
    }
    event["provenance"]["access"] = json!(["space"]);
    true
}

/// Each `umbel.toml` text `edits` names replaced, in order.
fn edit_config(dir: &Path, edits: &[(&str, &str)]) {
    let path = dir.join("umbel.toml");
    let mut text = std::fs::read_to_string(&path).unwrap();
    for (from, to) in edits {
        assert!(text.contains(from), "{from} is not in umbel.toml");
        text = text.replacen(from, to, 1);
    }
    std::fs::write(path, text).unwrap();
}

/// A command run at the workspace's command line, which must succeed: its data.
fn local(dir: &Path, command: &str, input: &Value) -> Value {
    let (code, stdout) = run_in(
        dir,
        &["--format", "json", "call", command, &input.to_string()],
    );
    let answer: Value = serde_json::from_slice(&stdout)
        .unwrap_or_else(|_| panic!("{command}: {}", String::from_utf8_lossy(&stdout)));
    assert_eq!(code, 0, "{command}: {answer}");
    assert_eq!(answer["success"], json!(true), "{command}: {answer}");
    answer["data"].clone()
}

/// What `token`'s caller reads of `alpha`: the commands of the events it lists, and the count
/// `space-list` gives it. Both heads are the cursor of the last event it lists.
async fn reads(client: &Client, token: &str) -> (Vec<String>, u64) {
    let listed = ok(
        client,
        token,
        "event-list",
        json!({ "space": "alpha", "limit": 200 }),
    )
    .await;
    let events = listed["events"]
        .as_array()
        .unwrap_or_else(|| panic!("{listed}"));
    let commands = events
        .iter()
        .map(|event| event["command"].as_str().unwrap().to_owned())
        .collect();
    let last = events.last().map(|event| event["cursor"].clone());
    let spaces = ok(client, token, "space-list", json!({})).await;
    let alpha = spaces["spaces"]
        .as_array()
        .unwrap_or_else(|| panic!("{spaces}"))
        .iter()
        .find(|space| space["id"] == json!("alpha"))
        .unwrap_or_else(|| panic!("{spaces}"));
    let count = alpha["events"]
        .as_u64()
        .unwrap_or_else(|| panic!("{spaces}"));
    if let Some(last) = last {
        assert_eq!(listed["head"], last, "event-list's head: {listed}");
        assert_eq!(alpha["head"], last, "space-list's head: {spaces}");
    }
    (commands, count)
}

/// bo lists and counts none of ada's earlier events, only his own new one; ada lists hers, the
/// ideas events and the local sync's, and not bo's.
async fn check(client: &Client, ada: &str, bo: &str, when: &str) {
    let (bo_listed, bo_count) = reads(client, bo).await;
    let (ada_listed, _) = reads(client, ada).await;
    assert_eq!(
        bo_listed,
        ["memory-remember"],
        "{when}: bo lists only his own event"
    );
    assert_eq!(
        bo_count,
        bo_listed.len() as u64,
        "{when}: space-list counts for bo what he does not list: {bo_listed:?}"
    );
    for command in ["ideas-capture", "ideas-review-stage", "sources-sync"] {
        assert!(
            ada_listed.iter().any(|listed| listed == command),
            "{when}: ada's {command} event: {ada_listed:?}"
        );
    }
    assert!(
        !ada_listed.iter().any(|listed| listed == "memory-remember"),
        "{when}: bo's private record's event is his: {ada_listed:?}"
    );
}

/// bo acknowledges, for `consumer`, the last event he reads: nothing is left after it for him.
async fn acknowledges(client: &Client, bo: &str, consumer: &str) {
    let listed = ok(
        client,
        bo,
        "event-list",
        json!({ "space": "alpha", "consumer": consumer, "limit": 200 }),
    )
    .await;
    let head = listed["head"].clone();
    let acked = ok(
        client,
        bo,
        "event-ack",
        json!({ "space": "alpha", "consumer": consumer, "cursor": head }),
    )
    .await;
    assert_eq!(acked["acknowledged"], head, "{consumer}: {acked}");
    let after = ok(
        client,
        bo,
        "event-list",
        json!({ "space": "alpha", "consumer": consumer }),
    )
    .await;
    assert_eq!(after["acknowledged"], head, "{consumer}: {after}");
    assert_eq!(after["events"], json!([]), "{consumer}: {after}");
    assert_eq!(after["head"], head, "{consumer}: {after}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn adas_ideas_events_from_before_the_fix_stay_hers_after_a_move_to_hosted() {
    let mut deployment = deployment().await;
    for server in &mut deployment.servers {
        server.kill();
    }
    let dir = deployment.dir.path().to_path_buf();

    // Used locally, as `human:ada`: a sync the space reads, a private idea and a review of it.
    edit_config(
        &dir,
        &[
            ("local_id = \"idp/ada\"", "local_id = \"ada\""),
            ("mode = \"oauth\"", "mode = \"none\""),
        ],
    );
    local(&dir, "knowledge-refresh", &json!({ "space": "alpha" }));
    let captured = local(
        &dir,
        "ideas-capture",
        &json!({ "space": "alpha", "ideas": [{ "statement": format!("{IDEA} gardens want shade in summer."), "type": "position" }] }),
    );
    let idea = first_id(&captured);
    local(
        &dir,
        "ideas-review-stage",
        &json!({ "space": "alpha", "name": "Ada review", "proposals": [{ "decide": "affirm", "idea": idea, "version": 1, "reason": "Ada's own review." }] }),
    );

    // Its ideas events as the code before #3296's fix left them, with the derived indexes,
    // which a store keeps beside the stream, rebuilt from the lines.
    let state = dir.join("state");
    let mut journaled = rewrite(&state.join("journal.jsonl"), &journaled_before_the_fix);
    if let Ok(segments) = std::fs::read_dir(state.join("journal")) {
        for segment in segments {
            journaled += rewrite(&segment.unwrap().path(), &journaled_before_the_fix);
        }
    }
    assert_eq!(journaled, 2, "the capture's and the review's entries");
    let stream = state.join("spaces/alpha");
    assert_eq!(
        rewrite(&stream.join("events.jsonl"), &projected_before_the_fix),
        2
    );
    for derived in ["events.idx", "events.vis.sqlite3"] {
        let _ = std::fs::remove_file(stream.join(derived));
    }

    // Moved to the hosted mode: `human:ada` is `human:idp/ada`'s legacy principal.
    edit_config(
        &dir,
        &[
            ("local_id = \"ada\"", "local_id = \"idp/ada\""),
            ("mode = \"none\"", "mode = \"oauth\""),
        ],
    );
    deployment.servers = vec![Server::spawn(&dir), Server::spawn(&dir)];
    deployment.balancer =
        Balancer::start(&[deployment.servers[0].address, deployment.servers[1].address]).await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    // bo's first write in the hosted workspace: a record of his own, and its event.
    ok(
        &client,
        &bo,
        "memory-remember",
        crate::support::fact("Bo's note", "A note bo keeps.", json!({ "space": "alpha" })),
    )
    .await;
    check(&client, &ada, &bo, "the stream as it was").await;
    acknowledges(&client, &bo, "before").await;

    // A rebuild projects the journal entries again, as the code before the fix wrote them.
    local(&dir, "event-rebuild", &json!({ "space": "alpha" }));
    let rebuilt = std::fs::read_to_string(stream.join("events.jsonl")).unwrap();
    assert!(
        rebuilt
            .lines()
            .filter(|line| line.contains("\"ideas-"))
            .all(|line| line.contains("\"access\":[\"space\"]")),
        "the rebuild projects the entries as written"
    );
    check(&client, &ada, &bo, "after a rebuild").await;

    acknowledges(&client, &bo, "after").await;
}
