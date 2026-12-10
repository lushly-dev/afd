//! Journal lifecycle tests (D230, #1770): what is recorded, rotated segments with count & age
//! retention and safety floor, group-commit fsync policy, streamed catch-up & rebuild, per-space
//! projection lock isolation, and backup/restore/doctor integration.
use crate::support::*;
use afd::{Actor, ActorKind, ApprovalPolicy, fixed_clock};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use umbel::HostBuilder;
use umbel::workspace::{JournalReads, JournalSync, Workspace};

fn human(id: &str) -> Actor {
    Actor::new(ActorKind::Human).with_id(id)
}

/// Mutable clock for testing age-based retention deterministically.
struct StepClock {
    now_ms: AtomicI64,
}

impl StepClock {
    fn new(start_ms: i64) -> Self {
        Self {
            now_ms: AtomicI64::new(start_ms),
        }
    }

    fn advance_days(&self, days: i64) {
        self.now_ms.fetch_add(days * 86_400_000, Ordering::SeqCst);
    }
}

impl afd::Clock for StepClock {
    fn now(&self) -> i64 {
        self.now_ms.load(Ordering::SeqCst)
    }
}

fn closed_segment_names(dir: &Path) -> Vec<String> {
    let seg_dir = dir.join("state").join("journal");
    let Ok(read) = fs::read_dir(seg_dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = read
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .collect();
    names.sort();
    names
}

fn all_journal_entries(dir: &Path) -> Vec<afd::JournalEntry> {
    let mut entries = Vec::new();
    for name in closed_segment_names(dir) {
        let path = dir.join("state").join("journal").join(name);
        let text = fs::read_to_string(path).unwrap();
        entries.extend(afd::parse_journal(&text).unwrap());
    }
    let active = dir.join("state").join("journal.jsonl");
    if active.exists() {
        let text = fs::read_to_string(active).unwrap();
        entries.extend(afd::parse_journal(&text).unwrap());
    }
    entries
}

#[test]
fn config_v9_accepts_journal_lifecycle_keys_and_v8_refuses_them() {
    let dir = workspace(
        r#"
config_version = 10

[journal]
record_failures = true
lock_timeout_ms = 5000
reads = "digest"
segment_bytes = 8192
max_segments = 4
max_age_days = 14
sync = "always"
"#,
    );
    let ws = Workspace::open(dir.path()).unwrap();
    let j = &ws.config().journal;
    assert_eq!(j.reads, JournalReads::Digest);
    assert_eq!(j.segment_bytes, 8_192);
    assert_eq!(j.max_segments, 4);
    assert_eq!(j.max_age_days, 14);
    assert_eq!(j.sync, JournalSync::Always);

    // Schema agrees with valid v10 config.
    let validator = schema_validator("workspace-config.v10");
    let parsed: toml::Value =
        toml::from_str(&fs::read_to_string(dir.path().join("umbel.toml")).unwrap()).unwrap();
    let json_val = serde_json::to_value(parsed).unwrap();
    assert!(
        validator.is_valid(&json_val),
        "schema rejected valid v10 journal config"
    );

    // Defaults on v9 when [journal] omits the new keys.
    let def_dir = workspace("config_version = 10\n");
    let def_ws = Workspace::open(def_dir.path()).unwrap();
    assert_eq!(def_ws.config().journal.reads, JournalReads::Off);
    assert_eq!(def_ws.config().journal.segment_bytes, 16 * 1024 * 1024);
    assert_eq!(def_ws.config().journal.max_segments, 16);
    assert_eq!(def_ws.config().journal.max_age_days, 30);
    assert_eq!(def_ws.config().journal.sync, JournalSync::Group);

    // Version 8 refuses the new v9 keys (the retired reader, the migrator's input since D259).
    let refused = umbel::workspace::ConfigFile::parse_retired(
        "config_version = 8\n\n[journal]\nreads = \"all\"\n",
    )
    .and_then(|file| file.into_config(std::path::Path::new("/w/ws")))
    .unwrap_err();
    assert_eq!(refused.code(), "WORKSPACE_CONFIG_INVALID", "{refused}");
    assert!(refused.message().contains("journal.reads"), "{refused}");

    // Invalid enum and out-of-range values are rejected on v9.
    for bad in [
        "config_version = 10\n[journal]\nreads = \"sometimes\"\n",
        "config_version = 10\n[journal]\nsync = \"maybe\"\n",
        "config_version = 10\n[journal]\nsegment_bytes = 100\n",
        "config_version = 10\n[journal]\nmax_segments = 99999\n",
        "config_version = 10\n[journal]\nmax_age_days = 99999\n",
    ] {
        let bad_dir = workspace(bad);
        assert!(
            Workspace::open(bad_dir.path()).is_err(),
            "expected error for: {bad}"
        );
    }
}

#[tokio::test]
async fn reads_off_default_skips_ordinary_reads_and_keeps_mutations_and_gated_commands() {
    let dir = workspace("config_version = 10\n");
    let gated_confirm = fixture("audit-check", |_, _| {
        afd::success(json!({ "checked": true }))
    })
    .with_confirm_prompt("Confirm audit check?");
    let gated_approval = fixture("audit-review", |_, _| afd::success(json!({ "ok": true })))
        .with_approval(ApprovalPolicy::Required);

    let host = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .register(failing_mutation("note-explode"))
        .register(fixture("note-peek", |_, _| {
            afd::success(json!({ "secret": "peek-data" }))
        }))
        .register(gated_confirm)
        .register(gated_approval)
        .seal()
        .unwrap();

    let actor = agent("local");
    // Ordinary reads: skipped under default `journal.reads = "off"`.
    assert!(
        call(&host, actor.clone(), "note-peek", json!({}))
            .await
            .success
    );
    assert!(
        call(&host, actor.clone(), "space-list", json!({}))
            .await
            .success
    );
    assert!(
        call(&host, actor.clone(), "event-list", json!({}))
            .await
            .success
    );
    assert!(
        call(&host, actor.clone(), "workspace-show", json!({}))
            .await
            .success
    );
    assert!(all_journal_entries(dir.path()).is_empty());

    // Mutations (success and failure) + gated/audit commands are recorded.
    assert!(
        call(&host, actor.clone(), "note-remember", json!({"text": "m1"}))
            .await
            .success
    );
    assert!(
        !call(&host, actor.clone(), "note-explode", json!({}))
            .await
            .success
    );
    assert!(
        call(&host, actor.clone(), "audit-check", json!({}))
            .await
            .success
    );
    // Approval-gated read gets held (failed result with APPROVAL_REQUIRED), still recorded as audit trail.
    let held = call(&host, actor.clone(), "audit-review", json!({})).await;
    assert!(!held.success);

    let commands: Vec<String> = all_journal_entries(dir.path())
        .into_iter()
        .map(|entry| entry.command)
        .collect();
    assert_eq!(
        commands,
        vec![
            "note-remember",
            "note-explode",
            "audit-check",
            "audit-review"
        ]
    );
}

#[tokio::test]
async fn reads_digest_redacts_reads_and_reads_all_records_plain() {
    let canary = "CANARY_READ_PAYLOAD_8842";
    let digest_dir = workspace("config_version = 10\n[journal]\nreads = \"digest\"\n");
    let digest_host = HostBuilder::open(digest_dir.path())
        .unwrap()
        .register(fixture("note-peek", move |_, _| {
            afd::success(json!({ "body": canary }))
        }))
        .seal()
        .unwrap();
    let res = call(
        &digest_host,
        agent("local"),
        "note-peek",
        json!({ "query": canary }),
    )
    .await;
    assert!(res.success);
    let raw = fs::read_to_string(digest_dir.path().join("state/journal.jsonl")).unwrap();
    assert!(
        !raw.contains(canary),
        "digest mode leaked read payload: {raw}"
    );
    let entries = all_journal_entries(digest_dir.path());
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].command, "note-peek");
    assert_eq!(
        entries[0]
            .input
            .get("dev.umbel/journal")
            .and_then(Value::as_str),
        Some("digest")
    );

    let all_dir = workspace("config_version = 10\n[journal]\nreads = \"all\"\n");
    let all_host = HostBuilder::open(all_dir.path())
        .unwrap()
        .register(fixture("note-peek", move |_, _| {
            afd::success(json!({ "body": canary }))
        }))
        .seal()
        .unwrap();
    assert!(
        call(
            &all_host,
            agent("local"),
            "note-peek",
            json!({ "query": canary })
        )
        .await
        .success
    );
    let raw_all = fs::read_to_string(all_dir.path().join("state/journal.jsonl")).unwrap();
    assert!(raw_all.contains(canary));
}

#[tokio::test]
async fn segment_rotation_retention_by_count_and_safety_floor() {
    let start_ms = 1_767_225_600_000i64; // 2026-01-01T00:00:00Z
    let clock = Arc::new(StepClock::new(start_ms));
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]
[spaces.second]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 2
max_age_days = 0
sync = "group"
"#,
    );

    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_clock(Arc::clone(&clock))
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    // Write enough mutations to produce 5+ rotations; count retention prunes to max_segments = 2.
    let pad = "p".repeat(1_200);
    for i in 0..20 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("entry-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }

    let closed = closed_segment_names(dir.path());
    assert!(
        !closed.is_empty() && closed.len() <= 2,
        "expected 1..=2 closed segments (max_segments=2), got {closed:?}"
    );
    let entries = all_journal_entries(dir.path());
    let seqs: Vec<u64> = entries.iter().map(|e| e.seq).collect();
    for pair in seqs.windows(2) {
        assert_eq!(
            pair[1],
            pair[0] + 1,
            "seqs must stay strictly contiguous: {seqs:?}"
        );
    }
    assert_eq!(*seqs.last().unwrap(), 20);
    assert_eq!(events(dir.path(), "main").len(), 20);
    assert!(umbel::doctor::run(dir.path()).healthy());

    // Two-space safety floor: plant a pending marker on `second` pointing at the oldest remaining
    // closed segment, trigger several more rotations on `main`, and prove that segment is NOT
    // pruned while `second`'s marker exists — then clear it and verify pruning resumes.
    let protected_seg = closed[0].clone();
    let protected_seq: u64 = protected_seg
        .strip_prefix("seg-")
        .unwrap()
        .split('-')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let second_pending = dir.path().join("state/spaces/second/pending");
    fs::create_dir_all(&second_pending).unwrap();
    let marker = second_pending.join(format!("{protected_seq:020}"));
    fs::write(&marker, b"").unwrap();

    for i in 20..32 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("pinned-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    let while_pinned = closed_segment_names(dir.path());
    assert!(
        while_pinned.contains(&protected_seg),
        "pending marker on `second` must protect {protected_seg} from count pruning: {while_pinned:?}"
    );
    assert!(
        while_pinned.len() > 2,
        "safety floor must allow > max_segments while pinned: {while_pinned:?}"
    );

    fs::remove_file(&marker).unwrap();
    for i in 32..38 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("unpinned-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    let after_clear = closed_segment_names(dir.path());
    assert!(
        after_clear.len() <= 2 && !after_clear.contains(&protected_seg),
        "after clearing pending marker, {protected_seg} must be pruned to <=2: {after_clear:?}"
    );
}

#[tokio::test]
async fn age_retention_prunes_expired_segments_while_keeping_monotonic_seq() {
    let start_ms = 1_767_225_600_000i64; // 2026-01-01T00:00:00Z
    let clock = Arc::new(StepClock::new(start_ms));
    // Pure age retention: max_segments = 0 disables count pruning so only max_age_days acts.
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 0
max_age_days = 7
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_clock(Arc::clone(&clock))
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    let pad = "a".repeat(1_200);
    for i in 0..12 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("old-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    let old_segments = closed_segment_names(dir.path());
    assert!(
        old_segments.len() >= 3,
        "expected >=3 closed segments before expiry, got {old_segments:?}"
    );

    // Advance 10 days (> max_age_days = 7) and trigger a rotation.
    clock.advance_days(10);
    for i in 12..16 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("fresh-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    let after = closed_segment_names(dir.path());
    for old in &old_segments {
        assert!(
            !after.contains(old),
            "expired segment {old} should be pruned by max_age_days: {after:?}"
        );
    }
    // Even if every old segment expired and the active file rotated empty, the newest closed
    // segment stays as the sequence anchor and the next entry is strictly monotonic (seq 17).
    let next = call(
        &host,
        agent("local"),
        "note-remember",
        json!({ "text": "after-expiry" }),
    )
    .await;
    assert!(next.success, "{next:?}");
    let entries = all_journal_entries(dir.path());
    assert_eq!(entries.last().unwrap().seq, 17);
    assert_eq!(events(dir.path(), "main").len(), 17);
}

#[tokio::test]
async fn event_rebuild_after_retention_preserves_prefix_and_refuses_corrupt_prefix() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 1
max_age_days = 0
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_clock(fixed_clock(1_767_225_600_000))
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    let pad = "r".repeat(1_200);
    for i in 0..16 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("item-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    // Confirm retention actually pruned early journal entries (first retained seq > 1).
    let retained = all_journal_entries(dir.path());
    assert!(
        retained[0].seq > 1,
        "expected retention to prune early entries, first retained seq={}",
        retained[0].seq
    );
    let events_before = events(dir.path(), "main");
    assert_eq!(events_before.len(), 16);

    // Rebuilding after retention must preserve all 16 events and their exact event seq cursors!
    let rebuilt = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(rebuilt.data.unwrap()["rebuilt"][0]["events"], 16);
    assert_eq!(events(dir.path(), "main"), events_before);

    // Deleting the last pre-retention event at the boundary must also be refused (not silently
    // shifting retained events' cursors).
    let path = events_path(dir.path(), "main");
    let orig_text = fs::read_to_string(&path).unwrap();
    let orig_lines: Vec<&str> = orig_text.lines().collect();
    let first_retained_seq = retained[0].seq;
    let boundary_idx = orig_lines
        .iter()
        .position(|line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .and_then(|v| v.get("journalSeq").and_then(Value::as_u64))
                .is_some_and(|j| j >= first_retained_seq)
        })
        .expect("retained event present in stream");
    assert!(boundary_idx >= 1, "expected pre-retention prefix lines");
    let mut missing_boundary = orig_lines.clone();
    missing_boundary.remove(boundary_idx - 1);
    let missing_text = format!("{}\n", missing_boundary.join("\n"));
    fs::write(&path, &missing_text).unwrap();
    let refused_gap = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(
        !refused_gap.success,
        "expected rebuild to refuse deleted boundary event"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), missing_text);

    // Corrupting a line in the pre-retention prefix must cause `event-rebuild` to fail cleanly
    // WITHOUT destroying or overwriting `events.jsonl`.
    let mut lines: Vec<String> = orig_lines.iter().map(|s| (*s).to_owned()).collect();
    lines[0] = "{not-valid-event".to_owned();
    let damaged_text = format!("{}\n", lines.join("\n"));
    fs::write(&path, &damaged_text).unwrap();

    let failed = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(!failed.success, "expected rebuild to refuse corrupt prefix");
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        damaged_text,
        "failed rebuild must not overwrite events.jsonl"
    );
}

#[tokio::test]
async fn workspace_journal_sink_continues_monotonic_seq_and_preserves_unterminated_entry() {
    use afd::{JournalContextDigest, JournalRange, JournalRecord, JournalSink};

    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 0
max_age_days = 0
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_clock(fixed_clock(1_767_225_600_000))
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    // Rotate at least once, then write one small entry so `state/journal.jsonl` is guaranteed
    // non-empty before we strip its trailing `\n`.
    let pad = "w".repeat(1_200);
    for i in 0..8 {
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "text": format!("seed-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    assert!(!closed_segment_names(dir.path()).is_empty());
    let small = call(
        &host,
        agent("local"),
        "note-remember",
        json!({ "text": "active-tail" }),
    )
    .await;
    assert!(small.success, "{small:?}");

    let active = dir.path().join("state/journal.jsonl");
    assert!(
        active.exists(),
        "expected non-empty active journal before stripping trailing newline"
    );
    let mut bytes = fs::read(&active).unwrap();
    while bytes.ends_with(b"\n") {
        bytes.pop();
    }
    fs::write(&active, &bytes).unwrap();

    let sink = host.workspace().journal_sink();
    let rec = JournalRecord {
        timestamp: "2026-01-01T00:00:00.000Z".to_owned(),
        trace_id: Some("trace-sink".to_owned()),
        idempotency_key: None,
        command: "custom-write".to_owned(),
        input: json!({ "k": "v" }),
        actor: None,
        context_digest: JournalContextDigest {
            hash: "sha256:00".to_owned(),
            interface: Some("cli".to_owned()),
        },
        context: None,
        context_omitted: None,
        output_budget: None,
        result: afd::success(json!({ "ok": true })),
        duration_ms: 1.0,
        tape: None,
    };
    let appended = sink.append(rec).await.unwrap();
    assert_eq!(
        appended.seq, 10,
        "sink must continue monotonic seq past closed segments and unterminated active tail"
    );
    let read_all = sink.read(JournalRange::all()).await.unwrap();
    assert_eq!(
        read_all.len(),
        10,
        "all 10 entries (including unterminated #9) must survive"
    );
    assert_eq!(
        read_all.iter().map(|e| e.seq).collect::<Vec<_>>(),
        (1..=10).collect::<Vec<_>>()
    );

    // `last` keeps the range's last entries, in `seq` order, across closed segments and the
    // active file, as the `afd` sinks do (#4123).
    for (range, expected) in [
        (JournalRange::new().last(3), vec![8, 9, 10]),
        (JournalRange::new().last(1), vec![10]),
        (JournalRange::new().from(2).to(5).last(2), vec![4, 5]),
        (JournalRange::new().to(6).last(10), (1..=6).collect()),
        (JournalRange::new().last(0), vec![]),
        (JournalRange::new().from(11).last(3), vec![]),
    ] {
        let seqs: Vec<u64> = sink
            .read(range)
            .await
            .unwrap()
            .iter()
            .map(|e| e.seq)
            .collect();
        assert_eq!(seqs, expected, "{range:?}");
        assert_eq!(
            seqs,
            range
                .select(&read_all)
                .iter()
                .map(|e| e.seq)
                .collect::<Vec<_>>()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn per_space_projection_lock_isolation_holds_with_journal_policies() {
    use umbel::{JournalPolicies, JournalPolicy};

    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]
[spaces.second]

[journal]
reads = "off"
lock_timeout_ms = 60000
"#,
    );
    let policies = JournalPolicies::new().with("note-remember", JournalPolicy::Buffered);
    let host = Arc::new(
        HostBuilder::open(dir.path())
            .unwrap()
            .with_journal_policies(policies)
            .register(remember("note-remember"))
            .seal()
            .unwrap(),
    );

    let main_lock_path = dir.path().join("state/spaces/main/projection.lock");
    fs::create_dir_all(main_lock_path.parent().unwrap()).unwrap();
    let held_lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&main_lock_path)
        .unwrap();
    held_lock.lock().unwrap();

    // Start a write to `main` (which blocks waiting for `main`'s projection.lock AFTER releasing
    // PolicySink's queue mutex), then immediately write to `second` and verify `second` finishes
    // quickly without waiting on `main`!
    let host_main = Arc::clone(&host);
    let main_task = tokio::spawn(async move {
        call(
            &host_main,
            agent("writer-main"),
            "note-remember",
            json!({ "space": "main", "text": "blocked-on-main" }),
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // `main` waits on its lock for up to 60 s and nothing releases it until `second` is done. Had
    // `second` queued behind `main`'s projection, it would finish only once `main` gave up, so it
    // has 30 s, far more than load needs and far less than `main` waits. Elapsed time is not
    // otherwise the measure: host load can slow `second` on its own (#4838).
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        call(
            &host,
            agent("writer-second"),
            "note-remember",
            json!({ "space": "second", "text": "fast-with-policies" }),
        ),
    )
    .await
    .expect("PolicySink must not hold queue mutex across main's projection");
    assert!(res.success, "{res:?}");
    assert!(
        !main_task.is_finished(),
        "PolicySink must not hold queue mutex across main's projection: second finished only \
         after main gave up on its lock"
    );
    drop(held_lock);
    assert!(main_task.await.unwrap().success);
}

#[tokio::test]
async fn streamed_catch_up_and_rebuild_work_across_rotated_segments() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]
[spaces.second]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 16
max_age_days = 0
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_clock(fixed_clock(1_767_225_600_000))
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    let pad = "q".repeat(900);
    for i in 0..16 {
        let space = if i % 2 == 0 { "main" } else { "second" };
        let res = call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "space": space, "text": format!("ev-{i}-{pad}") }),
        )
        .await;
        assert!(res.success, "{res:?}");
    }
    assert!(
        closed_segment_names(dir.path()).len() >= 3,
        "expected multiple closed segments"
    );

    let main_before = events(dir.path(), "main");
    let second_before = events(dir.path(), "second");
    assert_eq!(main_before.len(), 8);
    assert_eq!(second_before.len(), 8);

    // Delete main's stream and rebuild from the segmented journal.
    fs::remove_file(events_path(dir.path(), "main")).unwrap();
    let rebuilt = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(events(dir.path(), "main"), main_before);

    // Truncate second's stream to the first 5 events, plant a per-space pending marker, and verify
    // `event-list` catches it up from the segmented journal.
    let second_path = events_path(dir.path(), "second");
    let lines: Vec<String> = fs::read_to_string(&second_path)
        .unwrap()
        .lines()
        .take(5)
        .map(str::to_owned)
        .collect();
    fs::write(&second_path, lines.join("\n") + "\n").unwrap();
    let pending_dir = dir.path().join("state/spaces/second/pending");
    fs::create_dir_all(&pending_dir).unwrap();
    fs::write(pending_dir.join(format!("{:020}", 16u64)), b"").unwrap();

    let listed = call(
        &host,
        agent("local"),
        "event-list",
        json!({ "space": "second" }),
    )
    .await;
    assert!(listed.success, "{listed:?}");
    assert_eq!(events(dir.path(), "second"), second_before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn per_space_projection_lock_does_not_block_journal_or_other_spaces() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "alpha"

[spaces.alpha]
[spaces.beta]

[journal]
reads = "off"
lock_timeout_ms = 5000
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    // Acquire an exclusive OS lock on `alpha`'s projection lock and hold it.
    let alpha_lock_path = dir.path().join("state/spaces/alpha/projection.lock");
    fs::create_dir_all(alpha_lock_path.parent().unwrap()).unwrap();
    let alpha_lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&alpha_lock_path)
        .unwrap();
    alpha_lock.lock().unwrap();

    // Mutations and reads on `beta` must succeed immediately without waiting on `alpha`!
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        call(
            &host,
            agent("local"),
            "note-remember",
            json!({ "space": "beta", "text": "unblocked" }),
        ),
    )
    .await
    .expect("beta mutation must not block on alpha's projection lock");
    assert!(res.success, "{res:?}");

    let listed = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        call(
            &host,
            agent("local"),
            "event-list",
            json!({ "space": "beta" }),
        ),
    )
    .await
    .expect("beta event-list must not block on alpha's projection lock");
    assert!(listed.success, "{listed:?}");
    assert_eq!(listed.data.unwrap()["events"].as_array().unwrap().len(), 1);

    drop(alpha_lock);
}

#[cfg(feature = "store-embedded")]
#[tokio::test]
async fn workspace_backup_and_restore_preserve_rotated_segments() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 16
max_age_days = 0
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    let pad = "b".repeat(1_200);
    for i in 0..10 {
        assert!(
            call(
                &host,
                agent("local"),
                "note-remember",
                json!({ "text": format!("bk-{i}-{pad}") }),
            )
            .await
            .success
        );
    }
    let orig_segments = closed_segment_names(dir.path());
    assert!(orig_segments.len() >= 2, "expected >= 2 closed segments");
    let orig_events = events(dir.path(), "main");

    let backed = call(
        &host,
        human("op"),
        "workspace-backup",
        json!({ "path": "backup-out" }),
    )
    .await;
    assert!(backed.success, "{backed:?}");

    let manifest: Value = serde_json::from_str(
        &fs::read_to_string(dir.path().join("backup-out/manifest.json")).unwrap(),
    )
    .unwrap();
    let journal_files: Vec<&str> = manifest["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["kind"] == "journal")
        .filter_map(|f| f["path"].as_str())
        .collect();
    assert!(
        journal_files.len() >= 3,
        "manifest must list closed segments + active journal: {journal_files:?}"
    );

    // Restore into a fresh workspace.
    let fresh_dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 16
max_age_days = 0
sync = "group"
"#,
    );
    // Copy backup directory inside fresh workspace so workspace-restore can read it.
    let backup_dest = fresh_dir.path().join("incoming-backup");
    copy_tree(&dir.path().join("backup-out"), &backup_dest);
    let fresh_host = HostBuilder::open(fresh_dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();
    let restored = call(
        &fresh_host,
        human("op"),
        "workspace-restore",
        json!({ "path": "incoming-backup" }),
    )
    .await;
    assert!(restored.success, "{restored:?}");
    assert_eq!(closed_segment_names(fresh_dir.path()), orig_segments);

    // Rebuild events in restored workspace and verify exact parity across all restored segments.
    fs::remove_file(events_path(fresh_dir.path(), "main")).unwrap();
    let rebuilt = call(
        &fresh_host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(events(fresh_dir.path(), "main"), orig_events);

    // Restoring into a workspace that already has closed journal segments must be refused.
    let refused = call(
        &fresh_host,
        human("op"),
        "workspace-restore",
        json!({ "path": "incoming-backup" }),
    )
    .await;
    assert!(
        !refused.success,
        "expected restore into non-empty journal to fail"
    );
    assert_eq!(refused.error.unwrap().code, "STORE_RESTORE_NOT_EMPTY");
}

#[tokio::test]
async fn event_rebuild_detects_missing_segment_across_256_segment_batch_boundary() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 0
max_age_days = 0
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    // Generate one real journal entry as a faithful template.
    let first = call(
        &host,
        agent("local"),
        "note-remember",
        json!({ "text": "seed" }),
    )
    .await;
    assert!(first.success, "{first:?}");
    let seed_line = fs::read_to_string(dir.path().join("state/journal.jsonl"))
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_owned();
    let (prefix, suffix) = seed_line.split_once("\"seq\":1,").unwrap();
    fs::remove_file(dir.path().join("state/journal.jsonl")).unwrap();

    // Write 258 single-entry closed segments (crossing SEGMENT_BATCH = 256).
    let seg_dir = dir.path().join("state/journal");
    fs::create_dir_all(&seg_dir).unwrap();
    for seq in 1..=258u64 {
        let line = format!("{prefix}\"seq\":{seq},{suffix}\n");
        let name = format!("seg-{seq:020}-{seq:020}.jsonl");
        fs::write(seg_dir.join(name), line).unwrap();
    }

    // Initial rebuild over all 258 segments produces a complete 258-event stream.
    let rebuilt = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(events(dir.path(), "main").len(), 258);
    let intact = fs::read_to_string(events_path(dir.path(), "main")).unwrap();

    // Remove segment 257 (immediately past the first 256-segment batch boundary): rebuild MUST
    // detect the sequence gap across batches and refuse without replacing the 258-event stream.
    fs::remove_file(seg_dir.join(format!("seg-{:020}-{:020}.jsonl", 257, 257))).unwrap();
    let gapped = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(
        !gapped.success,
        "event-rebuild must fail rather than silently drop segment 257 across the batch boundary"
    );
    assert_eq!(
        fs::read_to_string(events_path(dir.path(), "main")).unwrap(),
        intact,
        "failed rebuild must preserve the existing 258-event stream"
    );
}

#[tokio::test]
async fn event_rebuild_detects_missing_segment_at_closed_to_active_transition() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 0
max_age_days = 0
sync = "group"
"#,
    );
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    let first = call(
        &host,
        agent("local"),
        "note-remember",
        json!({ "text": "seed" }),
    )
    .await;
    assert!(first.success, "{first:?}");
    let seed_line = fs::read_to_string(dir.path().join("state/journal.jsonl"))
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_owned();
    let (prefix, suffix) = seed_line.split_once("\"seq\":1,").unwrap();

    // Closed segments 1..=257 + active journal holding entry 258.
    let seg_dir = dir.path().join("state/journal");
    fs::create_dir_all(&seg_dir).unwrap();
    for seq in 1..=257u64 {
        let line = format!("{prefix}\"seq\":{seq},{suffix}\n");
        let name = format!("seg-{seq:020}-{seq:020}.jsonl");
        fs::write(seg_dir.join(name), line).unwrap();
    }
    fs::write(
        dir.path().join("state/journal.jsonl"),
        format!("{prefix}\"seq\":258,{suffix}\n"),
    )
    .unwrap();

    // Initial rebuild produces the complete 258-event stream.
    let rebuilt = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(events(dir.path(), "main").len(), 258);
    let intact = fs::read_to_string(events_path(dir.path(), "main")).unwrap();

    // Remove closed segment 257 so closed segments end at 256 and active starts at 258:
    // rebuild MUST detect the closed->active gap and preserve the 258-event stream byte-for-byte.
    fs::remove_file(seg_dir.join(format!("seg-{:020}-{:020}.jsonl", 257, 257))).unwrap();
    let gapped = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    assert!(
        !gapped.success,
        "event-rebuild must fail rather than drop missing segment 257 before active entry 258"
    );
    assert_eq!(
        fs::read_to_string(events_path(dir.path(), "main")).unwrap(),
        intact,
        "failed rebuild must preserve the existing 258-event stream byte-for-byte"
    );
}

#[tokio::test]
async fn durable_append_after_external_rotation_continues_monotonic_seq() {
    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 4096
max_segments = 0
max_age_days = 0
sync = "always"
"#,
    );
    let host_a = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();
    let host_b = HostBuilder::open(dir.path())
        .unwrap()
        .register(remember("note-remember"))
        .seal()
        .unwrap();

    // Writer A appends and syncs the initial active journal.
    assert!(
        call(
            &host_a,
            agent("a"),
            "note-remember",
            json!({ "text": "a1" })
        )
        .await
        .success
    );
    // Writer B rotates the active journal into a closed segment.
    let pad = "b".repeat(1_500);
    for i in 0..4 {
        assert!(
            call(
                &host_b,
                agent("b"),
                "note-remember",
                json!({ "text": format!("b-{i}-{pad}") })
            )
            .await
            .success
        );
    }
    assert!(!closed_segment_names(dir.path()).is_empty());

    // Writer A creates/appends to the replacement active journal on a fresh durable batch.
    assert!(
        call(
            &host_a,
            agent("a"),
            "note-remember",
            json!({ "text": "a2" })
        )
        .await
        .success
    );
    let entries = all_journal_entries(dir.path());
    assert_eq!(
        entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
        (1..=6).collect::<Vec<_>>()
    );
    assert!(umbel::doctor::run(dir.path()).healthy());
}

#[cfg(feature = "store-embedded")]
fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&src, &dst);
        } else {
            fs::copy(&src, &dst).unwrap();
        }
    }
}

/// A mutation appended through the public sink marks the declared space its event joins, as the
/// host's projecting sink does, so the event log's `space` is always the projection's (phase 6
/// specification, amendments from step 2) and the space's next read catches it up.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_public_sink_marks_the_declared_space_a_mutation_names_and_no_other() {
    use afd::{JournalContextDigest, JournalRange, JournalRecord, JournalSink, ResultMetadata};

    let dir = workspace("config_version = 10\ndefault_space = \"main\"\n\n[spaces.main]\n");
    let workspace = Workspace::open(dir.path()).unwrap();
    let mutation_in = |space: &str| {
        let mut result = afd::success(json!({ "ok": true }));
        let mut metadata = ResultMetadata::default();
        metadata
            .extra
            .insert("dev.umbel/mutation".to_owned(), Value::Bool(true));
        metadata.extra.insert(
            "dev.umbel/space".to_owned(),
            Value::String(space.to_owned()),
        );
        result.metadata = Some(metadata);
        JournalRecord {
            timestamp: "2026-11-29T00:00:00.000Z".to_owned(),
            trace_id: None,
            idempotency_key: None,
            command: "demo-write".to_owned(),
            input: json!({}),
            actor: None,
            context_digest: JournalContextDigest {
                hash: "sha256:00".to_owned(),
                interface: None,
            },
            context: None,
            context_omitted: None,
            output_budget: None,
            result,
            duration_ms: 1.0,
            tape: None,
        }
    };
    let sink = workspace.journal_sink();
    let first = sink.append(mutation_in("main")).await.unwrap();
    let second = sink.append(mutation_in("other")).await.unwrap();
    assert_eq!((first.seq, second.seq), (1, 2));
    let marks = |space: &str| -> Vec<String> {
        fs::read_dir(dir.path().join("state/spaces").join(space).join("pending")).map_or_else(
            |_| Vec::new(),
            |entries| {
                entries
                    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            },
        )
    };
    assert_eq!(marks("main"), [format!("{:020}", 1)]);
    assert!(
        marks("other").is_empty(),
        "an undeclared space is never marked"
    );
    assert_eq!(
        sink.read(JournalRange::all()).await.unwrap(),
        [first, second]
    );
}
