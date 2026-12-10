//! Journal lifecycle scale test at 1,000,000 entries (#1770, D230).
//!
//! Ignored by default; run in release mode:
//! `cargo test --release --locked -p umbel --test it journal_scale -- --ignored --nocapture`
//!
//! Writes 1,000,000 journal entries split across 16 MiB closed segments in `state/journal/` plus
//! an active `state/journal.jsonl`, then measures wall-clock time AND process RSS growth for:
//! 1. Streamed catch-up of the final 10 entries (skips earlier closed segments without opening)
//! 2. Full `event-rebuild` streaming all 1,000,000 entries in O(1) memory
//! 3. `workspace-doctor` streaming all 1,000,000 entries in O(1) memory
//!
//! Asserts that RSS growth stays bounded far below the on-disk journal size.
use crate::support::*;
use afd::{Actor, ActorKind};
use serde_json::json;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::time::Instant;
use umbel::HostBuilder;

fn human(id: &str) -> Actor {
    Actor::new(ActorKind::Human).with_id(id)
}

/// Read `(current_rss_bytes, peak_rss_bytes)` without unsafe code (`VmRSS`/`VmHWM` on Linux,
/// `WorkingSet64`/`PeakWorkingSet64` on Windows).
fn rss_bytes() -> Option<(u64, u64)> {
    #[cfg(target_os = "linux")]
    {
        let status = fs::read_to_string("/proc/self/status").ok()?;
        let (mut rss, mut hwm) = (None, None);
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                rss = rest
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()
                    .map(|kb| kb * 1024);
            } else if let Some(rest) = line.strip_prefix("VmHWM:") {
                hwm = rest
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()
                    .map(|kb| kb * 1024);
            }
        }
        Some((rss?, hwm?))
    }
    #[cfg(windows)]
    {
        let pid = std::process::id();
        let out = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "$p = Get-Process -Id {pid}; \"$($p.WorkingSet64) $($p.PeakWorkingSet64)\""
                ),
            ])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut parts = text.split_whitespace();
        let cur: u64 = parts.next()?.parse().ok()?;
        let peak: u64 = parts.next()?.parse().ok()?;
        Some((cur, peak))
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        None
    }
}

#[tokio::test]
#[ignore = "scale test at 1,000,000 journal entries; run in release with --ignored --nocapture"]
async fn journal_scale_1m_entries_bounded_time_and_memory() {
    const TOTAL: u64 = 1_000_000;
    const TARGET_SEG_BYTES: u64 = 16 * 1024 * 1024;

    let dir = workspace(
        r#"
config_version = 10
default_space = "main"

[spaces.main]

[journal]
reads = "off"
segment_bytes = 16777216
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

    // Generate one real journal entry via the host to use as a faithful template.
    let first = call(
        &host,
        agent("writer"),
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
    let (prefix, suffix) = seed_line
        .split_once("\"seq\":1,")
        .expect("template starts with seq:1");

    // Write 1,000,000 entries across 16 MiB rotated segments + active journal.jsonl.
    let started = Instant::now();
    let seg_dir = dir.path().join("state/journal");
    fs::create_dir_all(&seg_dir).unwrap();
    let active_path = dir.path().join("state/journal.jsonl");
    let _ = fs::remove_file(&active_path);

    let mut total_bytes = 0u64;
    let mut seg_count = 0usize;
    let mut seg_first = 1u64;
    let mut seg_bytes = 0u64;
    let mut tmp_path = seg_dir.join(".building.jsonl");
    let mut out = BufWriter::with_capacity(256 * 1024, File::create(&tmp_path).unwrap());

    for seq in 1..=TOTAL {
        let mut line = String::with_capacity(seed_line.len() + 16);
        line.push_str(prefix);
        line.push_str("\"seq\":");
        line.push_str(&seq.to_string());
        line.push(',');
        line.push_str(suffix);
        line.push('\n');
        out.write_all(line.as_bytes()).unwrap();
        seg_bytes += line.len() as u64;
        total_bytes += line.len() as u64;

        if seg_bytes >= TARGET_SEG_BYTES && seq < TOTAL {
            out.flush().unwrap();
            drop(out);
            let seg_path = seg_dir.join(format!("seg-{seg_first:020}-{seq:020}.jsonl"));
            fs::rename(&tmp_path, &seg_path).unwrap();
            seg_count += 1;
            seg_first = seq + 1;
            seg_bytes = 0;
            tmp_path = seg_dir.join(".building.jsonl");
            out = BufWriter::with_capacity(256 * 1024, File::create(&tmp_path).unwrap());
        }
    }
    out.flush().unwrap();
    drop(out);
    fs::rename(&tmp_path, &active_path).unwrap();

    println!(
        "\nWrote {TOTAL} journal entries across {seg_count} closed segments + active ({:.1} MiB) in {:.2?}",
        total_bytes as f64 / (1024.0 * 1024.0),
        started.elapsed()
    );

    // 1. Measure full streamed event-rebuild over 1,000,000 entries.
    let rss_before_rebuild = rss_bytes();
    let rebuild_start = Instant::now();
    let rebuilt = call(
        &host,
        human("op"),
        "event-rebuild",
        json!({ "space": "main" }),
    )
    .await;
    let rebuild_elapsed = rebuild_start.elapsed();
    let rss_after_rebuild = rss_bytes();
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(rebuilt.data.unwrap()["rebuilt"][0]["events"], TOTAL);
    println!(
        "  event-rebuild (1,000,000 entries): {:.2?} (RSS before={:?}, after={:?})",
        rebuild_elapsed, rss_before_rebuild, rss_after_rebuild
    );
    if let (Some((before, _)), Some((after, peak))) = (rss_before_rebuild, rss_after_rebuild) {
        let delta = after.saturating_sub(before);
        println!(
            "  event-rebuild RSS delta: {:.1} MiB, peak working set: {:.1} MiB (on-disk journal: {:.1} MiB)",
            delta as f64 / (1024.0 * 1024.0),
            peak as f64 / (1024.0 * 1024.0),
            total_bytes as f64 / (1024.0 * 1024.0)
        );
        // Streaming rebuild must hold O(1) memory, far below half the on-disk journal size.
        assert!(
            peak < total_bytes / 2,
            "rebuild peak RSS ({peak} bytes) exceeded half the journal size ({total_bytes} bytes)"
        );
    }

    // 2. Measure streamed catch-up of 1 new mutation appended at seq 1,000,001 (must skip all
    //    earlier closed segments without opening them).
    let append_start = Instant::now();
    let appended = call(
        &host,
        agent("writer"),
        "note-remember",
        json!({ "text": "one-more" }),
    )
    .await;
    let append_elapsed = append_start.elapsed();
    assert!(appended.success, "{appended:?}");
    println!("  append + streamed catch-up at seq 1,000,001: {append_elapsed:.2?}");
    assert!(
        append_elapsed.as_secs() < 5,
        "append + streamed catch-up took too long: {append_elapsed:?}"
    );

    // 3. Measure workspace-doctor over 1,000,001 entries, including peak RSS.
    let rss_before_doc = rss_bytes();
    let doc_start = Instant::now();
    let report = umbel::doctor::run(dir.path());
    let doc_elapsed = doc_start.elapsed();
    let rss_after_doc = rss_bytes();
    assert!(report.healthy(), "{report:?}");
    println!(
        "  workspace-doctor (1,000,001 entries): {doc_elapsed:.2?} (RSS before={:?}, after={:?})",
        rss_before_doc, rss_after_doc
    );
    if let Some((_, peak)) = rss_after_doc {
        println!(
            "  workspace-doctor peak working set: {:.1} MiB (on-disk journal: {:.1} MiB)",
            peak as f64 / (1024.0 * 1024.0),
            total_bytes as f64 / (1024.0 * 1024.0)
        );
        assert!(
            peak < total_bytes / 2,
            "doctor peak RSS ({peak} bytes) exceeded half the journal size ({total_bytes} bytes)"
        );
    }
}
