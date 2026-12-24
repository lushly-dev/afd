//! Interrupted whole-review undo and concurrent writes to the kept idea.
use super::support::{data, stub::Stub};
use serde_json::{Value, json};
const APPLY: &str = "ideas-review-apply";
const KEEP: &str = "Plant marigolds by the path.";
fn stage(s: &Stub, proposals: Value) -> Value {
    let out = s.call(
        "ideas-review-stage",
        json!({"review":"new","proposals":proposals}),
    );
    let d = data(&out);
    json!({"review":d["review"],"part":"*","digest":d["digest"]})
}
fn reverse(s: &Stub, review: &Value) -> Value {
    stage(
        s,
        json!([{"decide":"undo","target":review["review"],"reason":"Separate beds."}]),
    )
}
fn fold(s: &Stub, keep: &str, start: usize, n: usize) -> Value {
    let out=s.call("ideas-capture",json!({"ideas":(start..start+n).map(|i|json!({"statement":format!("Plant marigolds in bed {i}."),"type":"principle"})).collect::<Vec<_>>()}));
    let rows = data(&out)["ideas"].as_array().unwrap();
    let input=stage(s,json!(rows.iter().map(|i|json!({"decide":"duplicate","idea":i["id"],"keep":keep,"reason":"Same bed."})).collect::<Vec<_>>()));
    assert_eq!(
        data(&s.person(APPLY, input.clone()))["applied"]["duplicate"],
        n
    );
    input
}
fn setup(n: usize) -> (Stub, String, Value) {
    let s = Stub::default();
    let out = s.call(
        "ideas-capture",
        json!({"ideas":[{"statement":KEEP,"type":"principle"}]}),
    );
    let k = data(&out)["ideas"][0]["id"].as_str().unwrap().to_owned();
    assert!(s.body("idea", &k).unwrap().get("reviewProgress").is_none());
    let input = reverse(&s, &fold(&s, &k, 0, n));
    (s, k, input)
}
#[test]
fn interrupt_every_write() {
    for n in 0..60 {
        let (s, k, input) = setup(3);
        s.state.lock().unwrap().stop_write = Some(n);
        let out = s.person(APPLY, input.clone());
        let fired = s.state.lock().unwrap().stop_write.take().is_none();
        if !fired {
            data(&out);
            return;
        }
        if out["success"] == false {
            data(&s.person(APPLY, input));
        }
        assert_eq!(s.body("idea", &k).unwrap()["sightings"], 1, "stop {n}");
    }
    panic!("never reached the end")
}
#[test]
fn delayed_worker_after_cleanup() {
    let (s, k, input) = setup(1);
    let (pause, wait) = std::sync::mpsc::channel();
    let (resume, go) = std::sync::mpsc::channel();
    s.state.lock().unwrap().pause_subtract = Some((pause, go));
    let other = s.clone();
    let second = input.clone();
    let slow = std::thread::spawn(move || other.person(APPLY, second));
    wait.recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    let fast = s.person(APPLY, input);
    s.state.lock().unwrap().match_identical = true;
    data(&s.call(
        "ideas-capture",
        json!({"ideas":[{"statement":KEEP,"type":"principle"}]}),
    ));
    resume.send(()).unwrap();
    let _ = slow.join().unwrap();
    assert_eq!(data(&fast)["applied"]["undo"], 1);
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
    assert!(s.body("idea", &k).unwrap().get("reviewProgress").is_none());
}
#[test]
fn old_writer_losing_progress_refuses() {
    for stop in [1, 2] {
        let (s, k, input) = setup(2);
        s.state.lock().unwrap().stop_undone = Some(stop);
        assert_eq!(s.person(APPLY, input.clone())["success"], false);
        let mut old = s.body("idea", &k).unwrap();
        old.as_object_mut().unwrap().remove("reviewProgress");
        s.state
            .lock()
            .unwrap()
            .records
            .insert(("idea".into(), k.clone()), old.clone());
        assert_eq!(s.person(APPLY, input)["error"]["code"], "CONFLICT");
        assert_eq!(s.body("idea", &k).unwrap(), old);
    }
}
#[test]
fn captures_folds_and_two_undos_share_a_keep() {
    let (s, k, input) = setup(2);
    s.state.lock().unwrap().stop_undone = Some(1);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    s.state.lock().unwrap().match_identical = true;
    data(&s.call(
        "ideas-capture",
        json!({"ideas":[{"statement":KEEP,"type":"principle"}]}),
    ));
    let second = reverse(&s, &fold(&s, &k, 3, 1));
    s.state.lock().unwrap().stop_undone = Some(1);
    assert_eq!(s.person(APPLY, second.clone())["success"], false);
    data(&s.person(APPLY, input));
    data(&s.person(APPLY, second.clone()));
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
    let again = reverse(&s, &second);
    data(&s.person(APPLY, again.clone()));
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 3);
    data(&s.person(APPLY, reverse(&s, &again)));
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
}

#[test]
fn unfinished_receipts_are_local_and_not_exported() {
    let (s, k, input) = setup(2);
    s.state.lock().unwrap().stop_undone = Some(1);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    let current = s.body("idea", &k).unwrap();
    assert!(current["reviewProgress"].is_object());
    let exported = s.call("ideas-export", json!({}));
    let items = &data(&exported)["items"];
    assert!(!items.to_string().contains("reviewProgress"));
    let other = Stub::default();
    let archive = json!({"items":items});
    data(&other.person("ideas-import", archive.clone()));
    assert!(
        other
            .body("idea", &k)
            .unwrap()
            .get("reviewProgress")
            .is_none()
    );
    data(&s.person("ideas-import", archive));
    assert_eq!(s.body("idea", &k).unwrap(), current);
    data(&s.person(APPLY, input));
}

#[test]
fn multiple_batches_share_one_keep() {
    let (s, k, input) = setup(19);
    s.state.lock().unwrap().stop_undone = Some(18);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    data(&s.person(APPLY, input));
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 1);
}

#[test]
fn a_full_keep_refuses_before_any_write() {
    let (s, k, input) = setup(1);
    {
        let mut st = s.state.lock().unwrap();
        let keep = st.records.get_mut(&("idea".into(), k.clone())).unwrap();
        keep["reviewProgress"] = json!(
            (0..16)
                .map(|i| (format!("prp-{i:024x}"), 1))
                .collect::<std::collections::BTreeMap<_, _>>()
        );
        st.writes.clear();
    }
    let out = s.person(APPLY, input);
    assert_eq!(out["error"]["code"], "CONFLICT");
    assert!(
        out["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("earlier")
    );
    assert!(s.state.lock().unwrap().writes.is_empty());
}

#[test]
fn interrupt_mixed_review_after_each_write() {
    for stop in 0..45 {
        let s = Stub::default();
        let cap=s.call("ideas-capture",json!({"ideas":(0..5).map(|i|json!({"statement":format!("Peas in plot {i}."),"type":"principle"})).collect::<Vec<_>>()}));
        let ids = &data(&cap)["ideas"];
        let seed = stage(
            &s,
            json!([{"decide":"affirm","version":1,"idea":ids[0]["id"],"reason":"Keep it."}]),
        );
        data(&s.person(APPLY, seed));
        let input = stage(
            &s,
            json!([
            {"decide":"decline","version":1,"idea":ids[0]["id"],"reason":"Wrong."},
            {"decide":"reword","version":1,"idea":ids[1]["id"],"statement":"Beans in plot one.","reason":"Correct."},
            {"decide":"affirm","version":1,"idea":ids[2]["id"],"reason":"Yes."},
            {"decide":"duplicate","idea":ids[3]["id"],"keep":ids[4]["id"],"reason":"Same."}
            ]),
        );
        s.state.lock().unwrap().stop_write = Some(stop);
        let answer = s.person(APPLY, input.clone());
        let fired = s.state.lock().unwrap().stop_write.take().is_none();
        if !fired {
            data(&answer);
            return;
        }
        if answer["success"] == false {
            let out = s.person(APPLY, input);
            assert_eq!(out["success"], true, "{stop} {out}");
        }
        assert_eq!(s.decided().len(), 4, "stop {stop}");
        assert_eq!(
            s.body("idea", ids[4]["id"].as_str().unwrap()).unwrap()["sightings"],
            2
        );
    }
    panic!("never reached the end")
}

#[test]
fn armed_but_untouched_exclusion_is_pulled() {
    let (s, k, input) = setup(1);
    s.state.lock().unwrap().stop_write = Some(3);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    let shown = s.call("ideas-review-show", json!({"review":input["review"]}));
    let id = data(&shown)["proposals"][0]["id"].as_str().unwrap();
    let out = s.page(APPLY, input, "local", &[id]);
    assert_eq!(data(&out)["pulled"][0]["proposal"], id);
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
}

#[test]
fn interrupted_full_batch_can_free_its_own_slots() {
    let s = Stub::default();
    let out=s.call("ideas-capture",json!({"ideas":(0..18).map(|i|json!({"statement":format!("Rose bed {i}."),"type":"principle"})).collect::<Vec<_>>()}));
    let rows = data(&out)["ideas"].as_array().unwrap();
    let keep = &rows[17]["id"];
    let input=stage(&s,json!(rows[..17].iter().map(|i|json!({"decide":"duplicate","idea":i["id"],"keep":keep,"reason":"Same bed."})).collect::<Vec<_>>()));
    s.state.lock().unwrap().stop_write = Some(17 + 16 + 16);
    assert_eq!(s.page(APPLY, input.clone(), "local", &[])["success"], false);
    data(&s.page(APPLY, input, "local", &[]));
    assert_eq!(
        s.body("idea", keep.as_str().unwrap()).unwrap()["sightings"],
        18
    );
}

#[test]
fn two_undos_of_one_fold_cannot_both_subtract() {
    let (s, k, first) = setup(1);
    let fold = s
        .state
        .lock()
        .unwrap()
        .records
        .values()
        .find(|p| p["decide"] == "duplicate")
        .unwrap()["id"]
        .clone();
    let second = reverse(&s, &json!({"review":fold}));
    for input in [&first, &second] {
        s.state.lock().unwrap().stop_write = Some(3);
        assert_eq!(s.person(APPLY, input.clone())["success"], false);
        s.state.lock().unwrap().stop_write = None;
    }
    s.state.lock().unwrap().stop_undone = Some(1);
    assert_eq!(s.person(APPLY, first.clone())["success"], false);
    s.state.lock().unwrap().match_identical = true;
    data(&s.call(
        "ideas-capture",
        json!({"ideas":[{"statement":KEEP,"type":"principle"}]}),
    ));
    let _ = s.person(APPLY, second);
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
    data(&s.person(APPLY, first));
}

#[test]
fn chained_folds_forward_current_total() {
    let s = Stub::default();
    let out=s.call("ideas-capture",json!({"ideas":(0..3).map(|i|json!({"statement":format!("Rose bed {i}."),"type":"principle"})).collect::<Vec<_>>()}));
    let mut ids: Vec<_> = data(&out)["ideas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    ids.sort();
    let input=stage(&s,json!((0..2).map(|i|json!({"decide":"duplicate","idea":ids[i],"keep":ids[i+1],"reason":"Same bed."})).collect::<Vec<_>>()));
    data(&s.person(APPLY, input));
    assert_eq!(s.body("idea", ids[2]).unwrap()["sightings"], 3);
}

fn siblings() -> (Stub, String, Value) {
    let s = Stub::default();
    let out=s.call("ideas-capture",json!({"ideas":(0..3).map(|i|json!({"statement":format!("Rose bed {i}."),"type":"principle"})).collect::<Vec<_>>()}));
    let ids = &data(&out)["ideas"];
    let input=stage(&s,json!((0..2).map(|i|json!({"decide":"duplicate","idea":ids[i]["id"],"keep":ids[2]["id"],"reason":"Same bed."})).collect::<Vec<_>>()));
    (s, ids[2]["id"].as_str().unwrap().to_owned(), input)
}

#[test]
fn arming_conflict_is_local() {
    let (s, k, input) = siblings();
    s.state.lock().unwrap().on_put_many = Some(|state| {
        state.on_put_many = Some(|state| {
            state.on_put_many = None;
            state.refuse_in_batch = Some((0, umbel_sdk::HostError::Conflict { current: None }));
        });
    });
    let out = s.person(APPLY, input);
    assert_eq!(data(&out)["applied"]["duplicate"], 1);
    assert_eq!(data(&out)["skipped"][0]["reason"], "proposal-changed");
    assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
}

#[test]
fn partial_marks_clear_both_receipts() {
    let (s, k, input) = siblings();
    s.state.lock().unwrap().fail_mark = Some(0);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    data(&s.person(APPLY, input));
    let idea = s.body("idea", &k).unwrap();
    assert_eq!(idea["sightings"], 3);
    assert!(idea.get("reviewProgress").is_none());
}

#[test]
fn retry_fold_after_keep_declined() {
    let s = Stub::default();
    let out=s.call("ideas-capture",json!({"ideas":(0..2).map(|i|json!({"statement":format!("Rose bed {i}."),"type":"principle"})).collect::<Vec<_>>()}));
    let ids = &data(&out)["ideas"];
    let input = stage(
        &s,
        json!([{"group":"beds","decide":"duplicate","idea":ids[0]["id"],"keep":ids[1]["id"],"reason":"Same."},{"group":"beds","decide":"decline","version":1,"idea":ids[1]["id"],"reason":"Wrong."}]),
    );
    s.state.lock().unwrap().fail_mark = Some(0);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    assert_eq!(data(&s.person(APPLY, input))["applied"]["duplicate"], 1);
}

#[test]
fn overlapping_targets_do_not_lock_a_part() {
    let (s, _, _) = setup(1);
    let (review, proposal) = {
        let state = s.state.lock().unwrap();
        let fold = state
            .records
            .values()
            .find(|p| p["decide"] == "duplicate")
            .unwrap();
        (fold["review"].clone(), fold["id"].clone())
    };
    let input = stage(
        &s,
        json!([{"decide":"undo","target":proposal,"reason":"Separate."},{"decide":"undo","target":review,"reason":"Separate."}]),
    );
    let out = s.person(APPLY, input);
    assert_eq!(data(&out)["applied"]["undo"], 1);
    assert_eq!(data(&out)["skipped"].as_array().unwrap().len(), 1);
}

#[test]
fn stopped_undo_does_not_live_restore_a_newer_fold() {
    let (s, k, input) = setup(1);
    let id = s
        .state
        .lock()
        .unwrap()
        .records
        .values()
        .find(|p| p["decide"] == "duplicate")
        .unwrap()["idea"]
        .as_str()
        .unwrap()
        .to_string();
    s.state.lock().unwrap().stop_keep = Some((k.clone(), 1));
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    let next = stage(
        &s,
        json!([{"decide":"duplicate","idea":id,"keep":k,"reason":"Fold again."}]),
    );
    let newer = s.person(APPLY, next);
    let retried = s.person(APPLY, input);
    data(&retried);
    if data(&newer)["applied"]["duplicate"] == 1 {
        assert_eq!(s.body("idea", &id).unwrap()["state"], "folded");
        assert_eq!(s.body("idea", &k).unwrap()["sightings"], 2);
    } else {
        assert_eq!(s.body("idea", &k).unwrap()["sightings"], 1);
    }
}

fn exclude(s: &Stub, mut input: Value) -> Value {
    let shown = s.call("ideas-review-show", json!({"review":input["review"]}));
    input["digest"] = data(&shown)["digest"].clone();
    s.page(
        APPLY,
        input,
        "local",
        &[data(&shown)["proposals"][0]["id"].as_str().unwrap()],
    )
}
#[test]
fn unrelated_member_change_does_not_override_exclusion() {
    let s = Stub::default();
    let out=s.call("ideas-capture",json!({"ideas":[{"statement":KEEP,"type":"principle"},{"statement":"Water twice.","type":"principle"}]}));
    let initial = stage(
        &s,
        json!(
            data(&out)["ideas"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| json!({"decide":"affirm","idea":i["id"],"version":1,"reason":"Yes."}))
                .collect::<Vec<_>>()
        ),
    );
    data(&s.person(APPLY, initial.clone()));
    let input = reverse(&s, &initial);
    s.state.lock().unwrap().fail_decision = Some(2);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    let id = s
        .state
        .lock()
        .unwrap()
        .records
        .values()
        .find(|p| p["decide"] == "affirm")
        .unwrap()["id"]
        .clone();
    let other = reverse(&s, &json!({"review":id}));
    data(&s.person(APPLY, other));
    assert_eq!(
        data(&exclude(&s, input))["pulled"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(s.decided().len(), 3);
}
#[test]
fn restored_affirmed_wording_must_finish_undo() {
    let s = Stub::default();
    let out = s.call(
        "ideas-capture",
        json!({"ideas":[{"statement":KEEP,"type":"principle"}]}),
    );
    let id = &data(&out)["ideas"][0]["id"];
    let initial = stage(
        &s,
        json!([{"decide":"affirm","idea":id,"version":1,"reason":"Yes."}]),
    );
    data(&s.person(APPLY, initial));
    let edit = stage(
        &s,
        json!([{"decide":"reword","idea":id,"version":1,"reason":"Clearer.","statement":"Plant beans."}]),
    );
    data(&s.person(APPLY, edit.clone()));
    let input = reverse(&s, &edit);
    s.state.lock().unwrap().stop_undone = Some(1);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    assert_eq!(data(&exclude(&s, input))["applied"]["undo"], 1);
}
#[test]
fn missing_source_owner_refuses() {
    let (s, k, input) = setup(1);
    s.state.lock().unwrap().stop_keep = Some((k.clone(), 1));
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    let mut st = s.state.lock().unwrap();
    let source = st
        .records
        .values_mut()
        .find(|v| v.get("foldTransfer").is_some())
        .unwrap();
    assert_eq!(source["state"], "live");
    source.as_object_mut().unwrap().remove("foldTransfer");
    drop(st);
    assert_eq!(s.person(APPLY, input.clone())["error"]["code"], "CONFLICT");
    assert_eq!(exclude(&s, input)["error"]["code"], "CONFLICT");
    assert!(s.body("idea", &k).unwrap().get("reviewProgress").is_some());
}
#[test]
fn fresh_digest_cleans_sibling() {
    let (s, k, mut input) = siblings();
    s.state.lock().unwrap().fail_mark = Some(0);
    assert_eq!(s.person(APPLY, input.clone())["success"], false);
    let shown = s.call("ideas-review-show", json!({"review":input["review"]}));
    input["digest"] = data(&shown)["digest"].clone();
    data(&s.person(APPLY, input));
    assert!(s.body("idea", &k).unwrap().get("reviewProgress").is_none());
}
