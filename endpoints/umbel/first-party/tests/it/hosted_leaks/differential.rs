//! The differentials: bo's answer to every probe before ada's writes, and after them through
//! each of the two processes, are equal, and none names what ada hid.
use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::inputs::{PROBED, unexpected};
use super::{
    Ids, Probe, Writes, ask, before_reading, ok, probes, timed_deployment, write, write_documents,
};
use crate::support::leaks::{self, comparable, differences};
use crate::support::net::Client;

/// Read `probes` as `token`'s caller: each comparable answer.
async fn read_all(client: &Client, token: &str, probes: &[Probe]) -> Vec<Value> {
    read_raw(client, token, probes)
        .await
        .into_iter()
        .map(comparable)
        .collect()
}

/// Read `probes` as `token`'s caller: each whole JSON-RPC reply, as it came.
async fn read_raw(client: &Client, token: &str, probes: &[Probe]) -> Vec<Value> {
    let mut out = Vec::new();
    for probe in probes {
        out.push(ask(client, token, probe).await);
    }
    out
}

/// What a passing differential leaves out of bo's answers: only a signal a case below accepts
/// and holds to its exact form (#3295), and only where that case shows it.
#[derive(Debug, Default)]
struct Masks {
    /// #3295, accepted: `sources-status`'s `collections[].lastSync.at`, which a sync of documents
    /// bo cannot read moves.
    last_sync: bool,
    /// The events of ada's run that bo reads.
    run: Option<Run>,
}

/// The events of ada's writes that bo reads in `alpha`, of the commands an issue names: #3295's
/// `sources-sync` and `knowledge-index`.
#[derive(Debug)]
struct Run {
    /// Their ids, which are also their cursors.
    events: BTreeSet<String>,
    /// bo's `alpha` head before them.
    head: String,
}

/// The commands whose events of ada's `writes` an accepted signal lets bo read (its issue and
/// case in the comment of each arm), and whether `lastSync.at` moves too; `None` for writes that move
/// nothing of bo's.
fn known_signals(writes: Writes) -> Option<(&'static [&'static str], bool)> {
    match writes {
        // #3295, accepted: bo_is_shown_only_that_a_sync_ran_and_when.
        Writes::Documents => Some((&["sources-sync", "knowledge-index"], true)),
        Writes::Ideas | Writes::Memory | Writes::Proposal => None,
    }
}

/// bo's events in `alpha`, and the head.
async fn bo_events(client: &Client, bo: &str) -> (Vec<Value>, String) {
    let listed = ok(
        client,
        bo,
        "event-list",
        json!({ "space": "alpha", "limit": 200 }),
    )
    .await;
    let events = listed["events"].as_array().cloned().unwrap_or_default();
    assert_eq!(listed["hasMore"], json!(false), "{listed}");
    (events, listed["head"].as_str().unwrap_or("").to_owned())
}

/// `answer` (comparable) of `command` with `masks` applied to its data, in the structured
/// content and in each content text: a run's events removed from `event-list`, a `cursor` or
/// `head` that is one of them read as the head before the run, the run's events taken from
/// `space-list`'s count of the space whose head it moved, and `sources-status`'s `lastSync.at`.
fn masked(mut answer: Value, command: &str, masks: &Masks) -> Value {
    fn data(command: &str, data: &mut Value, masks: &Masks) {
        if command == "sources-status" && masks.last_sync {
            for collection in data["collections"].as_array_mut().into_iter().flatten() {
                if let Some(sync) = collection
                    .get_mut("lastSync")
                    .and_then(Value::as_object_mut)
                    && sync.contains_key("at")
                {
                    sync.insert("at".into(), json!("<masked: #3295>"));
                }
            }
        }
        let Some(run) = &masks.run else {
            return;
        };
        let ours = |value: &Value| value.as_str().is_some_and(|id| run.events.contains(id));
        match command {
            "event-list" => {
                if let Some(events) = data.get_mut("events").and_then(Value::as_array_mut) {
                    events.retain(|event| !ours(&event["id"]));
                }
                for key in ["cursor", "head"] {
                    if data.get(key).is_some_and(ours) {
                        data[key] = json!(run.head);
                    }
                }
            }
            "space-list" => {
                for space in data["spaces"].as_array_mut().into_iter().flatten() {
                    if space.get("head").is_some_and(ours) {
                        space["head"] = json!(run.head);
                        if let Some(count) = space["events"].as_u64() {
                            space["events"] = json!(count - run.events.len() as u64);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let Some(result) = answer.get_mut("result").and_then(Value::as_object_mut) else {
        return answer;
    };
    for (key, value) in result.iter_mut() {
        match key.as_str() {
            "structuredContent" => {
                if let Some(found) = value.get_mut("data") {
                    data(command, found, masks);
                }
            }
            "content" => {
                for item in value.as_array_mut().into_iter().flatten() {
                    if let Some(found) = item.get_mut("text").and_then(|t| t.get_mut("data")) {
                        data(command, found, masks);
                    }
                }
            }
            _ => {}
        }
    }
    answer
}

/// The differential for `commands` around ada's `writes`: bo's first reading of each probe
/// answers what its input says (a success, or the exact error), and bo's answers before and
/// after, the later ones read once through each process, are equal and name no hidden id or
/// text bo's input does not. With `mask_known`, the signals [`known_signals`] names are masked
/// (their cases hold them to their accepted form); without it, nothing is.
async fn differential(writes: Writes, commands: &[&str], mask_known: bool) {
    let deployment = timed_deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    let ids: Ids = before_reading(&deployment, &ada, &bo).await;
    if writes == Writes::Proposal {
        write_documents(&deployment, &ada).await;
    }
    let listed = leaks::tool_names(&client, &bo).await;
    let probes = probes(commands, &listed, &ids);
    let before = read_all(&client, &bo, &probes).await;
    let wrong: Vec<String> = probes
        .iter()
        .zip(&before)
        .filter_map(|(probe, answer)| {
            unexpected(answer, probe.expect)
                .map(|why| format!("{}: {why}: {answer}", probe.label()))
        })
        .collect();
    assert!(
        wrong.is_empty(),
        "{writes:?}: bo's first reading:\n{}",
        wrong.join("\n")
    );
    let known = if mask_known {
        known_signals(writes)
    } else {
        None
    };
    let seen = match known {
        Some(_) => Some(bo_events(&client, &bo).await),
        None => None,
    };

    let hidden = write(&deployment, &ada, writes).await;
    let mut masks = Masks::default();
    if let (Some((kinds, last_sync)), Some((events, head))) = (known, seen) {
        let seen: BTreeSet<String> = events
            .iter()
            .filter_map(|e| e["id"].as_str().map(str::to_owned))
            .collect();
        let (now, _) = bo_events(&client, &bo).await;
        let run = now
            .iter()
            .filter(|e| e["id"].as_str().is_some_and(|id| !seen.contains(id)))
            .filter(|e| e["command"].as_str().is_some_and(|c| kinds.contains(&c)))
            .filter_map(|e| e["id"].as_str().map(str::to_owned))
            .collect();
        masks = Masks {
            last_sync,
            run: Some(Run { events: run, head }),
        };
    }
    let before: Vec<Value> = probes
        .iter()
        .zip(before)
        .map(|(probe, answer)| masked(answer, &probe.command, &masks))
        .collect();
    let needles = hidden.needles();
    let mut failures = Vec::new();
    // Once through each process, so each answers every probe after the writes.
    for process in 0..2 {
        let after = read_raw(&deployment.direct(process), &bo, &probes).await;
        for ((probe, was), reply) in probes.iter().zip(&before).zip(after) {
            // The needles are sought in the whole reply as it came, before it is normalized or
            // masked: those hide only volatile metadata and the known signal from the equality
            // below, never a hidden id or text.
            let raw = reply.to_string();
            let is = masked(comparable(reply), &probe.command, &masks);
            if *was != is {
                failures.push(format!(
                    "process {process}: {} changed:\n  {}",
                    probe.label(),
                    differences(was, &is).join("\n  ")
                ));
            }
            let text = raw;
            let asked = probe.input.to_string();
            for needle in &needles {
                if !asked.contains(needle.as_str()) && text.contains(needle.as_str()) {
                    failures.push(format!(
                        "process {process}: {} names {needle}",
                        probe.label()
                    ));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{writes:?}: {} differences:\n{}",
        failures.len(),
        failures.join("\n")
    );
    eprintln!(
        "{writes:?}: {} probes of {} commands, alike before and after; masked {masks:?}",
        probes.len(),
        commands.len()
    );
}

/// Read commands that show bo the events of ada's private ideas.
const IDEAS_EVENTS: [&str; 2] = ["event-list", "space-list"];

// Every probe, with #3295's accepted signals masked: `lastSync.at`, and the run's own `sources-sync` and
// `knowledge-index` events, with the `cursor`, `head` and `events` count they move.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_reads_alike_around_adas_hidden_documents() {
    differential(Writes::Documents, &PROBED, true).await;
}

// #3295, accepted (the owner, 2026-11-29): the third `sources-sync` signal of the 2026-11-08
// follow-up row. After ada syncs and indexes documents bo cannot read, bo is shown that a sync
// ran and when: a new `collections[].lastSync.at` in `sources-status`, and the run's own
// `sources-sync` and `knowledge-index` events (readable by the space) in `event-list`, with the
// `cursor`, `head` and `events` count they move. They describe the operator's source tree, not
// another principal's document. This case holds the signal to exactly that: every event the run
// adds for bo is one of those two commands, readable by the space and carrying no trace id of
// ada's, and `lastSync.at` moves in the synced space alone. The events name their actor, as
// every space-readable event does, so bo learns who synced too. `bo_reads_alike_around_adas_hidden_documents` holds that,
// with this masked, nothing else bo reads moves and no hidden id or text appears.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_is_shown_only_that_a_sync_ran_and_when() {
    let deployment = timed_deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    before_reading(&deployment, &ada, &bo).await;
    let status = |answer: &Value| -> Vec<Value> {
        answer["collections"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| c["lastSync"]["at"].clone())
            .collect()
    };
    // `lastSync.at` of each space bo reads: ada syncs `alpha` alone, so `beta`'s stays as it was.
    // (The differential's mask blanks `at` only in answers about `alpha`, which every
    // `sources-status` probe asks of.)
    let alpha = json!({ "space": "alpha" });
    let beta = json!({ "space": "beta" });
    let alpha_before = status(&ok(&client, &bo, "sources-status", alpha.clone()).await);
    let beta_before = status(&ok(&client, &bo, "sources-status", beta.clone()).await);
    let (seen, _) = bo_events(&client, &bo).await;
    let seen: BTreeSet<String> = seen
        .iter()
        .filter_map(|e| e["id"].as_str().map(str::to_owned))
        .collect();

    write(&deployment, &ada, Writes::Documents).await;

    let (now, _) = bo_events(&client, &bo).await;
    let added: Vec<&Value> = now
        .iter()
        .filter(|e| e["id"].as_str().is_some_and(|id| !seen.contains(id)))
        .collect();
    assert!(
        !added.is_empty(),
        "the accepted signal is no longer shown: update #3295's row"
    );
    for event in &added {
        let command = event["command"].as_str().unwrap_or("");
        assert!(
            ["sources-sync", "knowledge-index"].contains(&command),
            "bo is shown an event beyond the accepted signal: {event}"
        );
        assert_eq!(event["provenance"]["access"], json!(["space"]), "{event}");
        assert!(event.get("traceId").is_none(), "{event}");
        assert_eq!(event["provenance"]["traceId"], Value::Null, "{event}");
    }
    let alpha_after = status(&ok(&client, &bo, "sources-status", alpha).await);
    let beta_after = status(&ok(&client, &bo, "sources-status", beta).await);
    assert_ne!(
        alpha_before, alpha_after,
        "lastSync.at no longer moves: update #3295's row"
    );
    assert_eq!(
        beta_before, beta_after,
        "a sync of alpha moved beta's lastSync.at"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_reads_alike_around_adas_private_memory() {
    differential(Writes::Memory, &PROBED, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_reads_alike_around_adas_private_ideas() {
    differential(Writes::Ideas, &PROBED, false).await;
}

// #3296, measured unmasked: the `ideas-capture` and `ideas-review-stage` events of ada's private
// idea and review carry the records' own access (`principal:<ada>`), not `space`, so bo's
// `event-list` (its events, `cursor` and `head`) and `space-list` (`events`, `head`) neither show
// nor count them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_reads_alike_around_adas_private_ideas_events() {
    differential(Writes::Ideas, &IDEAS_EVENTS, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_reads_alike_around_adas_hidden_proposal() {
    differential(Writes::Proposal, &PROBED, false).await;
}
