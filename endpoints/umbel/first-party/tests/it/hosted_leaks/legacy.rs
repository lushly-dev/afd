//! Events written before #3296's fix (#3415): a host before it left a records-lane plugin's
//! event (ideas') readable by the space whatever its records' access. A workspace that kept
//! ideas then and moves to a hosted mode (owner decision 16) keeps those lines as written; they
//! are read as their writer's alone, and nothing stored is rewritten.
use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{Writes, before_reading, deployment, ok, write};
use crate::support::hosted::Deployment;
use crate::support::net::Client;

/// The commands of ada's private idea and review.
const IDEAS: [&str; 2] = ["ideas-capture", "ideas-review-stage"];

/// The events `token`'s caller lists in `alpha`.
async fn listed(client: &Client, token: &str) -> Vec<Value> {
    let listed = ok(
        client,
        token,
        "event-list",
        json!({ "space": "alpha", "limit": 200 }),
    )
    .await;
    assert_eq!(listed["hasMore"], json!(false), "{listed}");
    listed["events"].as_array().cloned().unwrap_or_default()
}

/// How many events `token`'s caller counts in `alpha`, by `space-list`.
async fn counted(client: &Client, token: &str) -> u64 {
    let spaces = ok(client, token, "space-list", json!({})).await;
    spaces["spaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|space| space["id"] == json!("alpha"))
        .and_then(|space| space["events"].as_u64())
        .unwrap_or_else(|| panic!("no count of alpha: {spaces}"))
}

/// The ideas events among `events` that ada wrote.
fn adas_ideas(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|event| {
            event["command"]
                .as_str()
                .is_some_and(|command| IDEAS.contains(&command))
                && event["provenance"]["principal"] == json!("human:idp/ada")
        })
        .cloned()
        .collect()
}

fn commands(events: &[Value]) -> BTreeSet<String> {
    events
        .iter()
        .filter_map(|event| event["command"].as_str().map(str::to_owned))
        .collect()
}

/// Put ada's ideas events in `alpha` back as a host before #3296's fix wrote them: event version 3,
/// and the envelope's access the default `space`, each line rewritten in place at its own length
/// (padded with spaces), so the stream keeps its identity and its offsets. The visibility index
/// beside it is left as such a host left it, schema version 1 with those events under `space`,
/// which an upgraded host must not read. Answers how many events were rewritten.
fn as_before_the_fix(deployment: &Deployment) -> usize {
    let dir = deployment.path("state/spaces/alpha");
    let path = dir.join("events.jsonl");
    let text = std::fs::read_to_string(&path).expect("alpha's events");
    let mut seqs = Vec::new();
    let mut out = String::with_capacity(text.len());
    for line in text.lines() {
        let event: Value = serde_json::from_str(line).expect("an event line");
        let adas = event["command"]
            .as_str()
            .is_some_and(|command| IDEAS.contains(&command))
            && event["provenance"]["principal"] == json!("human:idp/ada");
        if !adas {
            out.push_str(line);
            out.push('\n');
            continue;
        }
        assert_eq!(event["version"], json!(4), "{event}");
        // The bytes as they are, but for the two values: every other byte, and so the samples
        // the index checks the stream's identity by, stays where it was.
        let private = "\"access\":[\"principal:human:idp/ada\"]";
        assert_eq!(
            line.matches(private).count(),
            1,
            "written private to ada: {line}"
        );
        assert_eq!(line.matches("\"version\":4").count(), 1, "{line}");
        let space = "\"access\":[\"space\"]";
        let padded = format!("{space}{}", " ".repeat(private.len() - space.len()));
        let rewritten = line
            .replace(private, &padded)
            .replace("\"version\":4", "\"version\":3");
        assert_eq!(rewritten.len(), line.len());
        let reread: Value = serde_json::from_str(&rewritten).expect("still an event");
        assert_eq!(reread["version"], json!(3));
        assert_eq!(reread["provenance"]["access"], json!(["space"]));
        out.push_str(&rewritten);
        out.push('\n');
        seqs.push(event["seq"].as_i64().expect("a seq"));
    }
    assert_eq!(out.len(), text.len(), "the stream keeps its length");
    // In place: the same file, so its identity (device and inode) holds.
    {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .expect("the stream opened in place");
        file.write_all(out.as_bytes())
            .expect("the stream rewritten in place");
        file.sync_all().expect("synced");
    }
    let vis = rusqlite::Connection::open(dir.join("events.vis.sqlite3"))
        .expect("alpha's visibility index, built by the host");
    let mut moved = 0;
    for seq in &seqs {
        moved += vis
            .execute(
                "UPDATE event_access SET token = 'space' WHERE token = 'principal:human:idp/ada' AND seq = ?1",
                [seq],
            )
            .expect("an old host's row");
    }
    assert_eq!(moved, seqs.len(), "every rewritten event was in the index");
    vis.pragma_update(None, "user_version", 1)
        .expect("the old host's schema version");
    seqs.len()
}

// #3415: ada's private idea and review, kept by a host before #3296's fix, made events readable
// by the space. Read now, bo neither lists nor counts them, through either process, and ada
// still reads them, by the same principal they name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn adas_ideas_events_from_before_the_fix_stay_hers() {
    let deployment = deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    before_reading(&deployment, &ada, &bo).await;
    write(&deployment, &ada, Writes::Ideas).await;
    // A later event of bo's, so the stream's last line, which the index samples to know the
    // stream, is not one the rewrite touches.
    ok(
        &client,
        &bo,
        "memory-remember",
        crate::support::fact(
            "Bo later",
            "a later fact of bo's",
            json!({ "space": "alpha" }),
        ),
    )
    .await;
    // What bo reads with ada's events private, which builds the index current.
    let bo_count = counted(&client, &bo).await;
    let bo_listed = listed(&client, &bo).await.len();
    // ada's capture and review events, each private to her as #3296's fix wrote them, rewritten
    // as a host before the fix wrote them.
    let changed = as_before_the_fix(&deployment);
    assert!(changed >= IDEAS.len(), "{changed} events rewritten");
    // The stream as written: the lines bo would have read are there, readable by the space.
    let stream = std::fs::read_to_string(deployment.path("state/spaces/alpha/events.jsonl"))
        .expect("alpha's events");
    assert_eq!(
        stream
            .lines()
            .filter(|line| line.contains("\"access\":[\"space\"]") && line.contains("\"ideas-"))
            .count(),
        changed,
        "{stream}"
    );

    for process in 0..2 {
        let direct = deployment.direct(process);
        let bos = listed(&direct, &bo).await;
        assert!(
            commands(&adas_ideas(&bos)).is_empty(),
            "process {process}: bo lists ada's old ideas events: {bos:?}"
        );
        assert_eq!(bos.len(), bo_listed, "process {process}: {bos:?}");
        assert_eq!(counted(&direct, &bo).await, bo_count, "process {process}");
        let adas = adas_ideas(&listed(&direct, &ada).await);
        assert_eq!(adas.len(), changed, "process {process}: {adas:?}");
        // Each is shown with the access it is read by, not the stored `space`.
        for event in &adas {
            assert_eq!(event["version"], json!(3), "the rewritten line: {event}");
            assert_eq!(
                event["provenance"]["access"],
                json!(["principal:human:idp/ada"]),
                "process {process}: {event}"
            );
        }
        let adas = commands(&adas);
        for command in IDEAS {
            assert!(
                adas.contains(command),
                "process {process}: ada's {command}: {adas:?}"
            );
        }
    }
}
