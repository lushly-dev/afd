use super::super::index::{IndexBuilder, index_agrees, remove_index};
use super::super::test_projection::TestProjection;
use super::*;
use serde_json::json;

fn line(seq: u64, journal_seq: u64) -> String {
    json!({
        "version": 0,
        "id": format!("main:{seq}"),
        "space": "main",
        "seq": seq,
        "cursor": format!("v0:main:{seq}"),
        "journalSeq": journal_seq,
        "command": "x-y",
        "timestamp": "2026-11-02T10:15:00.000Z",
    })
    .to_string()
}

fn append(writer: &mut StreamWriter, seq: u64, journal_seq: u64) {
    writer
        .append(seq, journal_seq, &line(seq, journal_seq))
        .unwrap();
}

/// A scan's events' numbers and its three positions.
fn summary(scan: &ReadableScan) -> (Vec<u64>, u64, u64, u64) {
    (
        scan.events.iter().map(|event| event.seq()).collect(),
        scan.cursor,
        scan.head,
        scan.marked,
    )
}

fn range(start: u64, mark: u64, limit: usize, head: u64) -> ReadableRange {
    ReadableRange {
        start,
        mark,
        limit,
        head,
    }
}

/// `scan_readable` over the file, summarized.
fn scan(
    path: &Path,
    start: u64,
    mark: u64,
    limit: usize,
    head: u64,
    admits: Admits<'_>,
) -> (Vec<u64>, u64, u64, u64) {
    summary(
        &scan_readable(
            &TestProjection,
            path,
            range(start, mark, limit, head),
            admits,
        )
        .unwrap(),
    )
}

#[test]
fn a_missing_or_empty_stream_has_no_tail() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    assert_eq!(tail(&path).unwrap(), Tail::default());
    std::fs::write(&path, "").unwrap();
    assert_eq!(tail(&path).unwrap(), Tail::default());
    std::fs::write(&path, "\n\n").unwrap();
    assert_eq!(tail(&path).unwrap(), Tail::default());
}

#[test]
fn the_tail_is_read_from_the_end_and_a_torn_line_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    let mut writer = StreamWriter::open(&path).unwrap();
    append(&mut writer, 1, 4);
    append(&mut writer, 2, 9);
    assert_eq!(
        writer.tail(),
        Tail {
            seq: 2,
            journal_seq: 9
        }
    );
    let mut text = std::fs::read_to_string(&path).unwrap();
    text.push_str("{\"version\":0,\"id\":\"main:3\",\"se");
    std::fs::write(&path, &text).unwrap();
    assert_eq!(
        tail(&path).unwrap(),
        Tail {
            seq: 2,
            journal_seq: 9
        }
    );
    assert_eq!(
        read_after(&TestProjection, &path, 0, 10, 10).unwrap().len(),
        2
    );
}

#[test]
fn opening_for_append_cuts_a_torn_line_off() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    let mut writer = StreamWriter::open(&path).unwrap();
    append(&mut writer, 1, 1);
    drop(writer);
    let mut text = std::fs::read_to_string(&path).unwrap();
    let good = text.clone();
    text.push_str("{\"torn\"");
    std::fs::write(&path, &text).unwrap();
    let mut writer = StreamWriter::open(&path).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), good);
    append(&mut writer, 2, 2);
    assert_eq!(tail(&path).unwrap().seq, 2);
}

#[test]
fn a_long_last_line_is_found_across_chunks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    let mut writer = StreamWriter::open(&path).unwrap();
    let big = json!({ "version": 0, "seq": 1, "journalSeq": 1, "command": "x".repeat(3 * CHUNK as usize) })
        .to_string();
    writer.append(1, 1, &big).unwrap();
    assert_eq!(
        tail(&path).unwrap(),
        Tail {
            seq: 1,
            journal_seq: 1
        }
    );
}

#[test]
fn reading_pages_and_stops_at_the_head() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    let mut writer = StreamWriter::open(&path).unwrap();
    for seq in 1..=5 {
        append(&mut writer, seq, seq * 2);
    }
    let seqs = |events: Vec<Box<dyn EventView>>| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 0, 2, 5).unwrap()),
        [1, 2]
    );
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 2, 10, 5).unwrap()),
        [3, 4, 5]
    );
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 2, 10, 4).unwrap()),
        [3, 4]
    );
    assert!(
        read_after(&TestProjection, &path, 5, 10, 5)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_event_of_another_version_is_refused_naming_the_upgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    std::fs::write(&path, "{\"version\":7,\"seq\":1,\"journalSeq\":1}\n").unwrap();
    let Err(error) = read_after(&TestProjection, &path, 0, 10, 1) else {
        panic!("a newer event was read");
    };
    let EventsError::Damaged(message) = &error else {
        panic!("{error:?}");
    };
    assert!(
        message.ends_with("line 1 is event version 7; upgrade to read it."),
        "{message}"
    );
    assert!(!message.contains("is damaged"), "{message}");
}

fn index_records(path: &Path) -> Vec<(u64, u64)> {
    let bytes = std::fs::read(index_path(path)).unwrap();
    assert_eq!(bytes[..16], header());
    bytes[16..]
        .as_chunks::<16>()
        .0
        .iter()
        .map(|record| {
            (
                u64::from_le_bytes(record[..8].try_into().unwrap()),
                u64::from_le_bytes(record[8..].try_into().unwrap()),
            )
        })
        .collect()
}

/// Every `STRIDE`th event of the stream at `path` and the offset of its line.
fn expected_records(path: &Path) -> Vec<(u64, u64)> {
    let bytes = std::fs::read(path).unwrap();
    let (mut offset, mut number, mut records) = (0u64, 0u64, Vec::new());
    for line in bytes.split_inclusive(|byte| *byte == b'\n') {
        if line.last() == Some(&b'\n') && !line.iter().all(u8::is_ascii_whitespace) {
            number += 1;
            if number.is_multiple_of(STRIDE) {
                records.push((number, offset));
            }
        }
        offset += line.len() as u64;
    }
    records
}

fn stream_of(path: &Path, count: u64) {
    let mut writer = StreamWriter::open(path).unwrap();
    for seq in writer.tail().seq + 1..=count {
        append(&mut writer, seq, seq * 2);
    }
}

fn linear(
    path: &Path,
    start: u64,
    mark: u64,
    limit: usize,
    head: u64,
    admits: Admits<'_>,
) -> (Vec<u64>, u64, u64, u64) {
    let mut stream = Stream::open(&TestProjection, path, None).unwrap().unwrap();
    stream.index = None;
    summary(
        &scan_linear(&mut stream, start, mark, limit, head, admits)
            .unwrap()
            .0,
    )
}

fn overwrite_record(path: &Path, number: u64, seq: u64, offset: u64) {
    let index = index_path(path);
    let mut bytes = std::fs::read(&index).unwrap();
    let at = usize::try_from(HEADER_LEN + number * RECORD_LEN).unwrap();
    bytes[at..at + 16].copy_from_slice(&record_bytes(seq, offset));
    std::fs::write(&index, bytes).unwrap();
}

#[test]
fn an_append_writes_a_record_every_stride_and_a_reopen_continues() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 10);
    assert_eq!(index_records(&path).len(), 2);
    assert_eq!(index_records(&path), expected_records(&path));
    stream_of(&path, 13);
    assert_eq!(index_records(&path).len(), 3);
    assert_eq!(index_records(&path), expected_records(&path));
}

#[test]
fn a_missing_index_is_read_around_then_built_by_the_next_open() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 13);
    std::fs::remove_file(index_path(&path)).unwrap();
    let seqs = |events: Vec<Box<dyn EventView>>| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 9, 2, 13).unwrap()),
        [10, 11]
    );
    assert_eq!(
        scan(&path, 9, 9, 2, 13, &|_: &dyn EventView| true),
        linear(&path, 9, 9, 2, 13, &|_: &dyn EventView| true)
    );
    drop(StreamWriter::open(&path).unwrap());
    assert_eq!(index_records(&path), expected_records(&path));
}

#[test]
fn a_torn_record_is_cut_off_and_the_gap_filled() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 13);
    let index = index_path(&path);
    let file = OpenOptions::new().write(true).open(&index).unwrap();
    file.set_len(HEADER_LEN + RECORD_LEN + 7).unwrap();
    drop(file);
    let seqs = |events: Vec<Box<dyn EventView>>| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 11, 10, 13).unwrap()),
        [12, 13]
    );
    drop(StreamWriter::open(&path).unwrap());
    assert_eq!(index_records(&path), expected_records(&path));
    assert_eq!(index_records(&path).len(), 3);
}

#[test]
fn a_wrong_record_is_read_around_and_a_wrong_last_one_rebuilds_the_index() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 13);
    let good = index_records(&path);
    overwrite_record(&path, 1, 8, good[1].1 + 1);
    let seqs = |events: Vec<Box<dyn EventView>>| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 8, 2, 13).unwrap()),
        [9, 10]
    );
    assert_eq!(
        scan(&path, 8, 3, 2, 13, &|e: &dyn EventView| e
            .seq()
            .is_multiple_of(3)),
        linear(&path, 8, 3, 2, 13, &|e: &dyn EventView| e
            .seq()
            .is_multiple_of(3))
    );
    assert!(!index_agrees(&path, &expected_records(&path)));
    // A wrong middle record survives an open (only the last is checked); a wrong last one
    // does not.
    overwrite_record(&path, 2, 12, good[0].1);
    drop(StreamWriter::open(&path).unwrap());
    assert_eq!(index_records(&path), good);
    assert!(index_agrees(&path, &expected_records(&path)));
}

#[test]
fn records_past_a_cut_stream_are_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 13);
    let text = std::fs::read_to_string(&path).unwrap();
    let kept: String = text.split_inclusive('\n').take(6).collect();
    std::fs::write(&path, kept).unwrap();
    assert!(
        read_after(&TestProjection, &path, 9, 10, 13)
            .unwrap()
            .is_empty()
    );
    let mut writer = StreamWriter::open(&path).unwrap();
    assert_eq!(writer.tail().seq, 6);
    assert_eq!(index_records(&path), expected_records(&path));
    assert_eq!(index_records(&path).len(), 1);
    append(&mut writer, 7, 14);
    append(&mut writer, 8, 16);
    assert_eq!(index_records(&path), expected_records(&path));
}

#[test]
fn blank_lines_and_a_torn_tail_are_indexed_around() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    let mut text = String::from("\n");
    for seq in 1..=9 {
        text.push_str(&line(seq, seq));
        text.push('\n');
        if seq.is_multiple_of(3) {
            text.push_str("  \n");
        }
    }
    text.push_str("{\"version\":0,\"seq\":10,");
    std::fs::write(&path, &text).unwrap();
    // A reader with no index, then the index a writer builds over the blank lines.
    let seqs = |events: Vec<Box<dyn EventView>>| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 7, 10, 9).unwrap()),
        [8, 9]
    );
    let writer = StreamWriter::open(&path).unwrap();
    assert_eq!(writer.tail().seq, 9);
    assert_eq!(index_records(&path), expected_records(&path));
    assert_eq!(index_records(&path).len(), 2);
    drop(writer);
    let mut torn = std::fs::read_to_string(&path).unwrap();
    torn.push_str("{\"version\":0,");
    std::fs::write(&path, torn).unwrap();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 7, 10, 9).unwrap()),
        [8, 9]
    );
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 3, 2, 9).unwrap()),
        [4, 5]
    );
    assert_eq!(
        scan(&path, 5, 9, 1, 9, &|e: &dyn EventView| e.seq() != 9),
        linear(&path, 5, 9, 1, 9, &|e: &dyn EventView| e.seq() != 9)
    );
}

#[test]
fn indexed_reads_agree_with_the_linear_scan() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    let tail = 41;
    stream_of(&path, tail);
    assert_eq!(index_records(&path).len(), 10);
    type Reader = (&'static str, fn(&dyn EventView) -> bool);
    let readers: [Reader; 5] = [
        ("all", |_: &dyn EventView| true),
        ("none", |_: &dyn EventView| false),
        ("every seventh", |e: &dyn EventView| {
            e.seq().is_multiple_of(7)
        }),
        ("the last few", |e: &dyn EventView| e.seq() > 37),
        ("the first few", |e: &dyn EventView| e.seq() < 4),
    ];
    let seqs = |events: &[Box<dyn EventView>]| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    for (name, admits) in readers {
        let admits: Admits<'_> = &admits;
        for head in [tail, 38, 9, 4] {
            for start in (0..=head).step_by(3).chain([head, head + 2]) {
                for mark in [0, start, start + 2, head, 7] {
                    for limit in [0, 1, 3, 100] {
                        let mut stream =
                            Stream::open(&TestProjection, &path, None).unwrap().unwrap();
                        assert!(stream.covers(head) || head < STRIDE);
                        let Ok(indexed) =
                            scan_indexed(&mut stream, start, mark, limit, head, admits)
                        else {
                            panic!("{name}: the index was not used");
                        };
                        let expected = linear(&path, start, mark, limit, head, admits);
                        assert_eq!(scan(&path, start, mark, limit, head, admits), expected);
                        assert_eq!(
                            summary(&indexed),
                            expected,
                            "{name}: start {start}, mark {mark}, limit {limit}, head {head}"
                        );
                    }
                }
                for upto in [start, start.min(head)] {
                    assert_eq!(
                        last_readable_at(&TestProjection, &path, upto, admits).unwrap(),
                        linear(&path, 0, upto, 0, upto, admits).3,
                        "{name}: upto {upto}"
                    );
                }
                let plain: Vec<u64> = (start + 1..=head).take(3).collect();
                assert_eq!(
                    seqs(&read_after(&TestProjection, &path, start, 3, head).unwrap()),
                    plain
                );
            }
        }
        let count = count_readable(&TestProjection, &path, tail, admits).unwrap();
        let expected = (1..=tail)
            .filter(|seq| {
                let event = TestProjection.event(line(*seq, 0).as_bytes()).unwrap();
                admits(event.as_ref())
            })
            .count() as u64;
        assert_eq!(count.count, expected, "{name}");
    }
}

#[test]
fn an_index_written_whole_equals_the_one_appends_keep() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 13);
    let copy = dir.path().join("copy").join("events.jsonl");
    std::fs::create_dir_all(copy.parent().unwrap()).unwrap();
    let mut builder = IndexBuilder::create(&copy).unwrap();
    let mut offset = 0u64;
    for seq in 1..=13 {
        builder.line(seq, offset);
        offset += line(seq, seq * 2).len() as u64 + 1;
    }
    builder.finish().unwrap();
    assert_eq!(
        std::fs::read(index_path(&copy)).unwrap(),
        std::fs::read(index_path(&path)).unwrap()
    );
    let leftovers = std::fs::read_dir(copy.parent().unwrap()).unwrap().count();
    assert_eq!(leftovers, 1, "no temporary file stays behind");
    remove_index(&copy).unwrap();
    remove_index(&copy).unwrap();
    assert!(!index_path(&copy).exists());
}

#[test]
fn an_index_of_another_format_is_replaced_and_not_read() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 9);
    std::fs::write(index_path(&path), b"UMBELIDX\x07\x00\x00\x00junk junk junk").unwrap();
    assert!(index_agrees(&path, &expected_records(&path)));
    let seqs = |events: Vec<Box<dyn EventView>>| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    assert_eq!(
        seqs(read_after(&TestProjection, &path, 8, 10, 9).unwrap()),
        [9]
    );
    drop(StreamWriter::open(&path).unwrap());
    assert_eq!(index_records(&path), expected_records(&path));
}

#[test]
fn an_indexed_read_reads_nothing_before_its_block() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 21);
    // Line 2 is no longer an event, its length unchanged, so every record still names its
    // line: a read that reached it would fail.
    let text = std::fs::read_to_string(&path).unwrap();
    let mut lines: Vec<String> = text.lines().map(str::to_owned).collect();
    lines[1] = "x".repeat(lines[1].len());
    std::fs::write(&path, lines.join("\n") + "\n").unwrap();
    let seqs = |events: &[Box<dyn EventView>]| events.iter().map(|e| e.seq()).collect::<Vec<_>>();
    let even: Admits<'_> = &|e: &dyn EventView| e.seq().is_multiple_of(2);
    let (events, cursor, head, marked) = scan(&path, 17, 17, 2, 21, even);
    assert_eq!(events, [18, 20]);
    assert_eq!((cursor, head, marked), (20, 20, 16));
    assert_eq!(
        seqs(&read_after(&TestProjection, &path, 19, 10, 21).unwrap()),
        [20, 21]
    );
    // A page of 0 from the start (what `event-ack` once asked) reads back, not forward.
    let (_, cursor, head, marked) = scan(&path, 0, 19, 0, 21, even);
    assert_eq!((cursor, head, marked), (0, 20, 18));
    assert_eq!(
        last_readable_at(&TestProjection, &path, 19, even).unwrap(),
        18
    );
    // Without the index the whole stream is read, and the damage is found.
    remove_index(&path).unwrap();
    let error = scan_readable(&TestProjection, &path, range(17, 17, 2, 21), even).unwrap_err();
    assert!(error.to_string().contains("line 2"), "{error}");
}

#[test]
fn an_index_far_behind_its_stream_is_not_used_and_reads_agree() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.jsonl");
    stream_of(&path, 41);
    // Two records left of ten: well short of the head.
    let file = OpenOptions::new()
        .write(true)
        .open(index_path(&path))
        .unwrap();
    file.set_len(HEADER_LEN + 2 * RECORD_LEN).unwrap();
    drop(file);
    let stream = Stream::open(&TestProjection, &path, None).unwrap().unwrap();
    assert!(!stream.covers(41));
    assert!(stream.covers(11));
    let admits: Admits<'_> = &|e: &dyn EventView| e.seq().is_multiple_of(5);
    for (start, mark, limit) in [(0, 0, 3), (12, 30, 2), (39, 39, 0), (41, 3, 10)] {
        assert_eq!(
            scan(&path, start, mark, limit, 41, admits),
            linear(&path, start, mark, limit, 41, admits)
        );
    }
    assert_eq!(
        last_readable_at(&TestProjection, &path, 33, admits).unwrap(),
        30
    );
    assert_eq!(
        last_readable_at(&TestProjection, &path, 11, admits).unwrap(),
        10
    );
    assert_eq!(
        last_readable_at(&TestProjection, &path, 4, admits).unwrap(),
        0
    );
}

#[cfg(feature = "sqlite")]
#[test]
fn sealed_event_reads_visit_zero_hidden_lines_and_fall_back_when_vis_is_missing_or_corrupt() {
    use super::super::test_projection::projection;
    use super::super::vis::vis_path;
    use super::super::{FileEventLog, JournalOptions, JournalSync};
    use umbel_store::ReaderFilter;
    use umbel_store::state::{EventLog, JournalAppend};

    let dir = tempfile::tempdir().unwrap();
    let opts = || JournalOptions {
        lock_timeout_ms: 5_000,
        segment_bytes: 64 * 1024 * 1024,
        max_segments: 0,
        max_age_days: 0,
        sync: JournalSync::None,
    };
    let open = || FileEventLog::new(dir.path(), opts(), projection(), None);
    let log = open();

    let push = |access: Option<Vec<&str>>| {
        let tokens = access.map(|v| v.into_iter().map(str::to_owned).collect::<Vec<_>>());
        log.append(JournalAppend::new(
            move |seq| {
                let mut value = json!({
                    "seq": seq,
                    "ms": 1_767_225_600_000_i64,
                    "space": "main",
                });
                if let Some(tokens) = &tokens {
                    value["access"] = json!(tokens);
                }
                value.to_string()
            },
            Some("main".to_owned()),
        ))
        .unwrap();
    };

    // 5 readable events for bo: v0 (None), space, principal:human:bo, mixed, principal:human:bo.
    push(None);
    push(Some(vec!["space"]));
    push(Some(vec!["principal:human:bo"]));
    push(Some(vec!["space", "principal:human:bo"]));
    push(Some(vec!["principal:human:bo"]));
    // Followed by 1,000 hidden events for ada.
    for _ in 0..1_000 {
        push(Some(vec!["principal:human:ada"]));
    }
    let caught = log.catch_up("main").unwrap();
    assert_eq!(caught.events, 1_005);

    let bo = ReaderFilter::tokens(["space", "principal:human:bo"]).unwrap();
    let events_path = log.events_file("main").unwrap();
    let vis = vis_path(&events_path);
    assert!(vis.exists(), "catch_up creates events.vis.sqlite3");

    // Cold reopen (simulating a fresh process) must still visit 0 hidden lines.
    let cold = open();
    cold.reset_lines_read();
    let at_head = cold
        .scan_readable("main", range(1_005, 5, 50, 1_005), &bo)
        .unwrap();
    assert_eq!(summary(&at_head), (vec![], 5, 5, 5));
    assert_eq!(
        cold.lines_read(),
        0,
        "at-head sealed event-list must read 0 lines from events.jsonl"
    );

    cold.reset_lines_read();
    let page = cold
        .scan_readable("main", range(0, 2, 3, 1_005), &bo)
        .unwrap();
    assert_eq!(summary(&page), (vec![1, 2, 3], 3, 5, 2));
    assert_eq!(
        cold.lines_read(),
        3,
        "paged sealed event-list must read only the 3 returned lines"
    );

    cold.reset_lines_read();
    assert_eq!(cold.last_readable_at("main", 1_005, &bo).unwrap(), 5);
    assert_eq!(cold.lines_read(), 0, "event-ack must read 0 lines");

    cold.reset_lines_read();
    let counted = cold.count_readable("main", 1_005, &bo).unwrap();
    assert_eq!(counted, ReadableCount { count: 5, head: 5 });
    assert_eq!(cold.lines_read(), 0, "space-list must read 0 lines");

    // Missing visibility index falls back cleanly to stream scan with identical answers.
    std::fs::remove_file(&vis).unwrap();
    cold.reset_lines_read();
    assert_eq!(
        summary(
            &cold
                .scan_readable("main", range(0, 2, 3, 1_005), &bo)
                .unwrap()
        ),
        (vec![1, 2, 3], 3, 5, 2)
    );
    assert!(cold.lines_read() > 3, "fallback scans events.jsonl");
    assert_eq!(
        cold.count_readable("main", 1_005, &bo).unwrap(),
        ReadableCount { count: 5, head: 5 }
    );

    // Corrupt visibility index also falls back cleanly.
    std::fs::write(&vis, b"not a sqlite database").unwrap();
    cold.reset_lines_read();
    assert_eq!(cold.last_readable_at("main", 1_005, &bo).unwrap(), 5);
    assert!(cold.lines_read() > 0);

    // event-rebuild regenerates events.vis.sqlite3 and restores O(1) line reads.
    let rebuilt = cold
        .rebuild(&["main".to_owned()], &["main".to_owned()])
        .unwrap();
    assert_eq!(rebuilt, vec![1_005]);
    assert!(vis.exists(), "rebuild recreates events.vis.sqlite3");

    cold.reset_lines_read();
    assert_eq!(
        summary(
            &cold
                .scan_readable("main", range(1_005, 5, 50, 1_005), &bo)
                .unwrap()
        ),
        (vec![], 5, 5, 5)
    );
    assert_eq!(cold.last_readable_at("main", 1_005, &bo).unwrap(), 5);
    assert_eq!(
        cold.count_readable("main", 1_005, &bo).unwrap(),
        ReadableCount { count: 5, head: 5 }
    );
    assert_eq!(
        cold.lines_read(),
        0,
        "after rebuild, sealed reads visit 0 lines again"
    );
}

/// #3298 hardening: empty `access: Some([])` is hidden from `space`, multi-token merge respects
/// limit/order, stale `-journal` sidecars and corrupt visibility DBs self-heal, swapping
/// `events.jsonl` with another stream at the same `(seq, offset)` invalidates the stale DB, large
/// (>4096) streaming batches flush cleanly, and `rebuild` with preserved prefix keeps `vis` warm.
#[test]
fn visibility_index_handles_empty_access_stale_journal_stream_swap_and_retention() {
    use super::super::vis::vis_path;
    use super::super::{FileEventLog, JournalOptions, JournalSync};
    use std::sync::Arc;
    use umbel_store::ReaderFilter;
    use umbel_store::state::{EventLog, JournalAppend};

    let dir = tempfile::tempdir().unwrap();
    let opts = || JournalOptions {
        lock_timeout_ms: 5_000,
        segment_bytes: 64 * 1024 * 1024,
        max_segments: 0,
        max_age_days: 0,
        sync: JournalSync::None,
    };
    let open = || FileEventLog::new(dir.path(), opts(), Arc::new(TestProjection), None);
    let log = open();

    let push_payload = |access: Option<Vec<&str>>, pad: usize| {
        let tokens = access.map(|v| v.into_iter().map(str::to_owned).collect::<Vec<_>>());
        log.append(JournalAppend::new(
            move |seq| {
                let mut value = json!({
                    "seq": seq,
                    "ms": 1_767_225_600_000_i64,
                    "space": "main",
                    "pad": "x".repeat(pad),
                });
                if let Some(tokens) = &tokens {
                    value["access"] = json!(tokens);
                }
                value.to_string()
            },
            Some("main".to_owned()),
        ))
        .unwrap();
    };

    // Mix: empty access (hidden from everyone), space, bo, both, and >4096 hidden events to
    // exercise bounded streaming batch flushes plus a huge (>256B) hidden tail line.
    push_payload(Some(vec![]), 0);
    push_payload(Some(vec!["space"]), 0);
    push_payload(Some(vec!["principal:human:bo"]), 0);
    push_payload(Some(vec!["space", "principal:human:bo"]), 0);
    for seq in 5..=4_200 {
        push_payload(
            Some(vec!["principal:human:ada"]),
            if seq == 4_200 { 512 } else { 0 },
        );
    }
    assert_eq!(log.catch_up("main").unwrap().events, 4_200);

    let bo = ReaderFilter::tokens(["space", "principal:human:bo"]).unwrap();
    let space_only = ReaderFilter::tokens(["space"]).unwrap();
    let events_path = log.events_file("main").unwrap();
    let vis = vis_path(&events_path);

    // 1. Empty `access: Some([])` (seq 1) is NOT readable by `space` or `bo`; multi-token merge
    //    returns [2, 3] for limit 2 and [2, 3, 4] for limit 10, with 0 hidden lines read even
    //    with a 512-byte hidden tail line.
    log.reset_lines_read();
    let page2 = log
        .scan_readable("main", range(0, 0, 2, 4_200), &bo)
        .unwrap();
    assert_eq!(summary(&page2), (vec![2, 3], 3, 4, 0));
    assert_eq!(log.lines_read(), 2);
    log.reset_lines_read();
    assert_eq!(
        log.count_readable("main", 4_200, &space_only).unwrap(),
        ReadableCount { count: 2, head: 4 }
    );
    assert_eq!(log.lines_read(), 0);

    // 2. Plant a stale `-journal` sidecar and corrupt DB; `rebuild` clears `-journal` and restores
    //    0-line reads, and `VisWriter::open` self-heals when catching up after corruption.
    let journal_sidecar = PathBuf::from(format!("{}-journal", vis.display()));
    std::fs::write(&vis, b"corrupt vis bytes").unwrap();
    std::fs::write(&journal_sidecar, b"stale rollback journal").unwrap();
    push_payload(Some(vec!["space"]), 0);
    assert_eq!(log.catch_up("main").unwrap().events, 4_201);
    assert!(!journal_sidecar.exists(), "self-heal must remove -journal");
    log.reset_lines_read();
    assert_eq!(
        log.count_readable("main", 4_201, &bo).unwrap(),
        ReadableCount {
            count: 4,
            head: 4_201
        }
    );
    assert_eq!(log.lines_read(), 0);

    // 3. Replacing `events.jsonl` with a different stream having the EXACT same tail seq/offset
    //    and file length must invalidate the cached `events.vis.sqlite3` (stream identity check).
    let original_bytes = std::fs::read(&events_path).unwrap();
    let swapped_text =
        String::from_utf8(original_bytes)
            .unwrap()
            .replacen("1767225600000", "1767225600001", 1);
    let tmp_swap = events_path.with_extension("jsonl.swap");
    std::fs::write(&tmp_swap, swapped_text.as_bytes()).unwrap();
    std::fs::rename(&tmp_swap, &events_path).unwrap();
    // Now `open_verified` must reject the stale visibility DB and fall back to scanning the file.
    log.reset_lines_read();
    assert_eq!(
        log.count_readable("main", 4_201, &bo).unwrap(),
        ReadableCount {
            count: 4,
            head: 4_201
        }
    );
    assert!(
        log.lines_read() > 0,
        "replaced stream must invalidate stale events.vis.sqlite3 instead of serving cached counts"
    );

    // 4. `rebuild` restores `events.vis.sqlite3` cleanly (including after journal rotation/retention
    //    prefix preservation).
    std::fs::write(&journal_sidecar, b"stale rollback journal 2").unwrap();
    log.rebuild(&["main".to_owned()], &["main".to_owned()])
        .unwrap();
    assert!(!journal_sidecar.exists(), "rebuild must clear -journal");
    log.reset_lines_read();
    assert_eq!(
        log.count_readable("main", 4_201, &bo).unwrap(),
        ReadableCount {
            count: 4,
            head: 4_201
        }
    );
    assert_eq!(log.lines_read(), 0);
}

/// #3415: the visibility index holds what the projection that built it answered for each event's
/// access, so a projection of another epoch, which reads the same lines more narrowly, never
/// answers from it: it falls back to the stream, and its own catch-up rebuilds the index.
#[cfg(feature = "sqlite")]
#[test]
fn a_visibility_index_of_another_epoch_is_not_used() {
    use super::super::test_projection::{NarrowedProjection, projection};
    use super::super::{FileEventLog, JournalOptions, JournalSync};
    use std::sync::Arc;
    use umbel_store::ReaderFilter;
    use umbel_store::state::{EventLog, JournalAppend};

    // An event every reader of the space reads, as its line says.
    let entry = || {
        JournalAppend::new(
            |seq| {
                json!({ "seq": seq, "ms": 1_767_225_600_000_i64, "space": "main", "access": ["space"] })
                    .to_string()
            },
            Some("main".to_owned()),
        )
    };

    let dir = tempfile::tempdir().unwrap();
    let opts = || JournalOptions {
        lock_timeout_ms: 5_000,
        segment_bytes: 64 * 1024 * 1024,
        max_segments: 0,
        max_age_days: 0,
        sync: JournalSync::None,
    };
    let plain = FileEventLog::new(dir.path(), opts(), projection(), None);
    for _ in 0..3 {
        plain.append(entry()).unwrap();
    }
    plain.catch_up("main").unwrap();
    let bo = ReaderFilter::tokens(["space", "principal:human:bo"]).unwrap();
    plain.reset_lines_read();
    assert_eq!(
        plain.count_readable("main", 3, &bo).unwrap(),
        ReadableCount { count: 3, head: 3 }
    );
    assert_eq!(plain.lines_read(), 0, "the plain index answers");

    let narrowed = FileEventLog::new(dir.path(), opts(), Arc::new(NarrowedProjection), None);
    narrowed.reset_lines_read();
    assert_eq!(
        narrowed.count_readable("main", 3, &bo).unwrap(),
        ReadableCount::default(),
        "the plain index is not the narrowed projection's"
    );
    assert_eq!(narrowed.last_readable_at("main", 3, &bo).unwrap(), 0);
    assert_eq!(
        summary(
            &narrowed
                .scan_readable("main", range(0, 3, 10, 3), &bo)
                .unwrap()
        ),
        (vec![], 0, 0, 0)
    );
    assert!(narrowed.lines_read() > 0, "it read the stream");

    narrowed.append(entry()).unwrap();
    narrowed.catch_up("main").unwrap();
    narrowed.reset_lines_read();
    assert_eq!(
        narrowed.count_readable("main", 4, &bo).unwrap(),
        ReadableCount::default()
    );
    assert_eq!(narrowed.lines_read(), 0, "its catch-up rebuilt the index");
    plain.reset_lines_read();
    assert_eq!(
        plain.count_readable("main", 4, &bo).unwrap(),
        ReadableCount { count: 4, head: 4 }
    );
    assert!(
        plain.lines_read() > 0,
        "and the plain projection no longer uses it"
    );
}

/// #3415: an index built before its schema recorded the projection's epoch (schema version 1)
/// may hold `space` for a line the host now reads more narrowly: a reader does not use it, and
/// the next catch-up rebuilds it.
#[cfg(feature = "sqlite")]
#[test]
fn a_visibility_index_of_schema_version_1_is_not_used() {
    use super::super::test_projection::projection;
    use super::super::vis::vis_path;
    use super::super::{FileEventLog, JournalOptions, JournalSync};
    use umbel_store::ReaderFilter;
    use umbel_store::state::{EventLog, JournalAppend};

    let dir = tempfile::tempdir().unwrap();
    let opts = || JournalOptions {
        lock_timeout_ms: 5_000,
        segment_bytes: 64 * 1024 * 1024,
        max_segments: 0,
        max_age_days: 0,
        sync: JournalSync::None,
    };
    let log = FileEventLog::new(dir.path(), opts(), projection(), None);
    let entry = || {
        JournalAppend::new(
            |seq| {
                json!({ "seq": seq, "ms": 1_767_225_600_000_i64, "space": "main", "access": ["space"] })
                    .to_string()
            },
            Some("main".to_owned()),
        )
    };
    for _ in 0..2 {
        log.append(entry()).unwrap();
    }
    log.catch_up("main").unwrap();
    let vis = vis_path(&log.events_file("main").unwrap());
    rusqlite::Connection::open(&vis)
        .unwrap()
        .pragma_update(None, "user_version", 1)
        .unwrap();
    let bo = ReaderFilter::tokens(["space", "principal:human:bo"]).unwrap();
    log.reset_lines_read();
    assert_eq!(
        log.count_readable("main", 2, &bo).unwrap(),
        ReadableCount { count: 2, head: 2 }
    );
    assert!(log.lines_read() > 0, "a schema version 1 index is not read");

    log.append(entry()).unwrap();
    log.catch_up("main").unwrap();
    log.reset_lines_read();
    assert_eq!(
        log.count_readable("main", 3, &bo).unwrap(),
        ReadableCount { count: 3, head: 3 }
    );
    assert_eq!(log.lines_read(), 0, "the catch-up rebuilt it");
}
