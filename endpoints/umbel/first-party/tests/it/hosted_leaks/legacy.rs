//! Events written before #3296's fix (#3415): a host before it left a records-lane plugin's
//! event (ideas') readable by the space whatever its records' access. A workspace that kept
//! ideas then and moves to a hosted mode (owner decision 16) reads those lines as their writer's
//! alone (D233). Since the collapse to one event version (D259, #1931) the host reads only
//! version 5, so `umbel workspace migrate` writes that reading into each line: a version 3
//! plugin event open to the space becomes its writer's.
use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{Writes, before_reading, deployment, ok, write};
use crate::support::hosted::{Deployment, Server};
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

/// Put ada's ideas events in `alpha` back as a host before #3296's fix wrote them: event and
/// envelope version 3, and the envelope's access the default `space`, each line rewritten in place at its own length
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
        assert_eq!(event["version"], json!(5), "{event}");
        // The bytes as they are, but for the access and the two versions, the event's and its
        // envelope's: every other byte, and so the samples the index checks the stream's identity
        // by, stays where it was.
        let private = "\"access\":[\"principal:human:idp/ada\"]";
        assert_eq!(
            line.matches(private).count(),
            1,
            "written private to ada: {line}"
        );
        assert_eq!(line.matches("\"version\":5").count(), 2, "{line}");
        let space = "\"access\":[\"space\"]";
        let padded = format!("{space}{}", " ".repeat(private.len() - space.len()));
        let rewritten = line
            .replace(private, &padded)
            .replace("\"version\":5", "\"version\":3");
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
// by the space. This host refuses those lines until `umbel workspace migrate` moves them (D259);
// moved, bo neither lists nor counts them, through either process, and ada still reads them, by
// the same principal they name (D233).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn adas_ideas_events_from_before_the_fix_stay_hers() {
    let mut deployment = deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    before_reading(&deployment, &ada, &bo).await;
    write(&deployment, &ada, Writes::Ideas).await;
    // A later event of bo's, so the stream's last line is not one the rewrite touches.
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
    // The workspace is stopped, as an operator stops it to move it.
    for server in &mut deployment.servers {
        server.kill();
    }
    // ada's capture and review events, each private to her as #3296's fix wrote them, rewritten
    // as a host before the fix wrote them.
    let changed = as_before_the_fix(&deployment);
    assert!(changed >= IDEAS.len(), "{changed} events rewritten");
    let stream_path = deployment.path("state/spaces/alpha/events.jsonl");
    let stream = std::fs::read_to_string(&stream_path).expect("alpha's events");
    assert_eq!(
        stream
            .lines()
            .filter(|line| line.contains("\"access\":[\"space\"]") && line.contains("\"ideas-"))
            .count(),
        changed,
        "{stream}"
    );

    let (code, stdout) = crate::support::binary::run_in(
        deployment.dir.path(),
        &["workspace", "migrate", "backup=before-migrate"],
    );
    let migrated: Value = serde_json::from_slice(&stdout).expect("the migrator's result");
    assert_eq!(code, 0, "{migrated}");
    assert!(
        migrated["data"]["migrated"]
            .as_array()
            .expect("what moved")
            .iter()
            .any(|moved| moved["shape"] == json!("event")
                && moved["file"] == json!("state/spaces/alpha/events.jsonl")
                && moved["from"] == json!(3)),
        "{migrated}"
    );
    // The stream now says whose they are: every one of ada's ideas events is hers alone.
    let stream = std::fs::read_to_string(&stream_path).expect("alpha's events");
    let moved: Vec<Value> = stream
        .lines()
        .map(|line| serde_json::from_str(line).expect("an event line"))
        .collect();
    let moved = adas_ideas(&moved);
    assert_eq!(moved.len(), changed, "{stream}");
    for event in &moved {
        assert_eq!(event["version"], json!(5), "{event}");
        assert_eq!(
            event["provenance"]["access"],
            json!(["principal:human:idp/ada"]),
            "{event}"
        );
    }

    deployment.servers = vec![
        Server::spawn(deployment.dir.path()),
        Server::spawn(deployment.dir.path()),
    ];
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
        let adas = commands(&adas);
        for command in IDEAS {
            assert!(
                adas.contains(command),
                "process {process}: ada's {command}: {adas:?}"
            );
        }
    }
}
