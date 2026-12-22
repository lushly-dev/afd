//! The evidence a short journal count prints before its assertion fails (#5413).
//!
//! The journal is fail-open (D66): an append that fails is logged and the command still succeeds,
//! so a short count in [`super::shared_machines`] says nothing about why. This report puts the
//! rows, by phase, beside the journal errors each server logged. It prints counts and fixed error
//! kinds only ([`kind`]), never a log line's own text: that could hold an entry, a token, a key or a
//! connection string.

use std::collections::BTreeMap;
use std::fmt;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use umbel_store::memory::parse_instant;
use umbel_testkit_pg::PgCluster;

use crate::support::hosted::{DrainedLog, Server};

/// How long a stopped server's log may take to reach its end.
const DRAIN: Duration = Duration::from_secs(10);
/// What an entry's loss is logged as, in the product's own constant words (`src/journal.rs`,
/// `src/events/projector.rs`, `store-postgres/src/state/`, `store/src/error.rs`, and `afd`'s
/// `JournalRecorder`).
const LOSSES: [&str; 14] = [
    "WORKSPACE_LOCK_TIMEOUT",
    "state backend unavailable",
    "concurrent state conflict",
    "journal append drainer exited without replying",
    "journal append dropped before replying",
    "journal append callback or projection panicked",
    "The journal append did not finish",
    "the journal appended an entry it did not write",
    "journal_seq overflow",
    "head row",
    "postgresql codec error",
    "The journal filter panicked",
    "Recording a journal entry panicked",
    "is not a representable date",
];
/// `journal: ` errors that lose no entry (`src/journal_policy.rs`, `src/host/journal_redact.rs`).
const LOSSLESS: [&str; 5] = [
    "a sealed result's metadata",
    "the approval of ",
    "the intent of ",
    "the outcome of ",
    "the write-ahead file ",
];

/// The clock `at_ms` and the servers' log lines use: everything runs on one host.
pub fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    i64::try_from(since.as_millis()).unwrap()
}

/// The counted phases in order. Each runs from its start to the next one's.
#[derive(Debug, Clone)]
pub struct Phases {
    phases: Vec<Phase>,
    end: i64,
}

#[derive(Debug, Clone)]
struct Phase {
    name: String,
    expected: u64,
    start: i64,
}

impl Phases {
    pub fn starting(name: &str, expected: u64, start: i64) -> Self {
        let mut phases = Self {
            phases: Vec::new(),
            end: i64::MAX,
        };
        phases.next(name.to_owned(), expected, start);
        phases
    }

    pub fn next(&mut self, name: String, expected: u64, start: i64) {
        self.phases.push(Phase {
            name,
            expected,
            start,
        });
    }

    /// The last phase ended at `end`, inclusive.
    pub fn end(&mut self, end: i64) {
        self.end = end;
    }

    fn expected(&self) -> u64 {
        self.phases.iter().map(|p| p.expected).sum()
    }

    /// `(name, from, until)` of every bucket: before the first phase, each phase, after the last.
    fn buckets(&self) -> Vec<(&str, i64, i64)> {
        let after = self.end.saturating_add(1);
        let mut buckets = vec![("before warm-up", i64::MIN, self.phases[0].start)];
        for (i, phase) in self.phases.iter().enumerate() {
            let until = self.phases.get(i + 1).map_or(after, |next| next.start);
            buckets.push((&phase.name, phase.start, until));
        }
        buckets.push(("after the last burst", after, i64::MAX));
        buckets
    }

    /// The bucket holding `at`.
    fn bucket(&self, at: i64) -> usize {
        let buckets = self.buckets();
        buckets
            .iter()
            .position(|(_, _, until)| at < *until)
            .unwrap_or(buckets.len() - 1)
    }
}

/// Aggregates of the journal rows above `head_before`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Rows {
    count: u64,
    min_seq: u64,
    max_seq: u64,
    /// The head once both servers had stopped.
    head: u64,
    /// One count per [`Phases::buckets`].
    by_bucket: Vec<u64>,
}

impl Rows {
    fn sql(schema: &str, head_before: u64, phases: &Phases) -> String {
        let counts: String = phases
            .buckets()
            .iter()
            .map(|(_, from, until)| {
                format!(", count(*) FILTER (WHERE at_ms >= {from} AND at_ms < {until})")
            })
            .collect();
        format!(
            "SELECT count(*), coalesce(min(seq), 0), coalesce(max(seq), 0), \
             (SELECT journal_seq FROM \"{schema}\".head WHERE id = 1){counts} \
             FROM \"{schema}\".journal WHERE seq > {head_before};"
        )
    }

    /// Read `psql -A -t`'s one line of numbers.
    fn parse(line: &str) -> Option<Self> {
        let numbers: Vec<u64> = line
            .split('|')
            .map(|n| n.parse().ok())
            .collect::<Option<_>>()?;
        let [count, min_seq, max_seq, head, by_bucket @ ..] = numbers.as_slice() else {
            return None;
        };
        Some(Self {
            count: *count,
            min_seq: *min_seq,
            max_seq: *max_seq,
            head: *head,
            by_bucket: by_bucket.to_vec(),
        })
    }
}

/// One `journal: ` error line of a server's log.
#[derive(Debug, Clone, PartialEq, Eq)]
struct JournalError {
    at: Option<i64>,
    /// Whether the line means an entry was not appended.
    lost: bool,
    kind: String,
}

/// The journal error in `line`, as `tracing`'s default format writes it:
/// `<instant> ERROR <span>: <target>: journal: <message>`, with any number of spans.
fn journal_error(line: &str) -> Option<JournalError> {
    let (instant, rest) = line.trim_start().split_once(' ')?;
    let rest = rest.trim_start().strip_prefix("ERROR ")?;
    let (source, message) = rest.split_once(": journal: ")?;
    let target = source.rsplit(": ").next()?;
    if !target.starts_with("umbel") || target.contains(' ') {
        return None;
    }
    let lossless = LOSSLESS.iter().find(|start| message.starts_with(**start));
    Some(JournalError {
        at: parse_instant(instant).ok(),
        lost: lossless.is_none(),
        kind: lossless.map_or_else(|| kind(message), |start| start.trim_end().to_owned()),
    })
}

/// The kind of loss `message` reports: a SQLSTATE or one of [`LOSSES`]. Any other text is withheld,
/// PostgreSQL's own included, since a value may stand in it.
fn kind(message: &str) -> String {
    // `StoreError` and `StateError` write the class before the error they wrap.
    let error = ["i/o: ", "invalid state request: "]
        .iter()
        .find_map(|class| message.strip_prefix(class))
        .unwrap_or(message);
    let sqlstate = error
        .strip_prefix("postgresql error ")
        .and_then(|rest| rest.split_once(':'))
        .map(|(code, _)| code)
        .filter(|code| {
            code.len() == 5
                && code
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        });
    if let Some(code) = sqlstate {
        return format!("postgresql error {code}");
    }
    LOSSES
        .iter()
        .find(|loss| message.contains(**loss))
        .map_or("unrecognised error (text withheld)".to_owned(), |loss| {
            (*loss).to_owned()
        })
}

/// What [`collect`] found; its `Display` is the report.
pub struct Evidence {
    phases: Phases,
    head_before: u64,
    head_after: u64,
    /// `None` when the query failed.
    rows: Option<Rows>,
    /// Per server: its journal errors, and why its log may be cut short.
    servers: Vec<(Vec<JournalError>, Option<String>)>,
}

/// Stop every server, read its log to the end, then read the rows above `head_before`.
pub fn collect(
    servers: &mut [Server],
    content: &PgCluster,
    schema: &str,
    phases: Phases,
    head_before: u64,
    head_after: u64,
) -> Evidence {
    // All stopped before any log is waited on, so none keeps writing rows meanwhile.
    for server in servers.iter_mut() {
        server.kill();
    }
    let logs = servers.iter_mut().map(|s| s.stop_and_drain(DRAIN));
    let logs = logs.collect::<Vec<_>>();
    // The error is dropped: it would quote psql's own output.
    let rows = content
        .run_sql_tcp(
            content.superuser(),
            &Rows::sql(schema, head_before, &phases),
        )
        .ok()
        .and_then(|line| Rows::parse(&line));
    Evidence::new(phases, head_before, head_after, rows, &logs)
}

impl Evidence {
    fn new(
        phases: Phases,
        head_before: u64,
        head_after: u64,
        rows: Option<Rows>,
        logs: &[DrainedLog],
    ) -> Self {
        let servers = logs
            .iter()
            .map(|log| {
                let errors = log.lines.iter().filter_map(|line| journal_error(line));
                (errors.collect(), log.gap.clone())
            })
            .collect();
        Self {
            phases,
            head_before,
            head_after,
            rows,
            servers,
        }
    }

    /// The losses server `index` logged between the first phase's start and the last one's end: what
    /// the missing rows can be compared with.
    fn lost(&self, index: usize) -> u64 {
        let measured = self.phases.phases[0].start..=self.phases.end;
        let lost = |e: &&JournalError| e.lost && e.at.is_some_and(|at| measured.contains(&at));
        self.servers[index].0.iter().filter(lost).count() as u64
    }

    /// What the rows and errors say together. It names no cause: an error line does.
    fn reading(&self) -> String {
        let Some(rows) = &self.rows else {
            return "the rows could not be read, so the missing entries cannot be matched to errors"
                .to_owned();
        };
        let missing = self.phases.expected().saturating_sub(rows.count);
        let lost: u64 = (0..self.servers.len()).map(|i| self.lost(i)).sum();
        if missing == 0 {
            return format!("no row is missing; {lost} losses were logged");
        }
        let counts = format!("{missing} entries missing, {lost} losses logged");
        if self.servers.iter().any(|(_, gap)| gap.is_some()) {
            return format!("{counts}: a log is incomplete, so the two cannot be compared");
        }
        match lost.cmp(&missing) {
            std::cmp::Ordering::Equal => format!("{counts}: the counts agree"),
            std::cmp::Ordering::Less => {
                format!("{counts}: {} missing entries unmatched", missing - lost)
            }
            std::cmp::Ordering::Greater => {
                format!("{counts}: {} losses unmatched", lost - missing)
            }
        }
    }
}

impl fmt::Display for Evidence {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let line = |f: &mut fmt::Formatter<'_>, text: String| {
            writeln!(f, "UMBEL_EXIT_BACKENDS_JOURNAL: {text}")
        };
        line(
            f,
            format!(
                "expected at least {} entries, head advanced {} (before={}, after={})",
                self.phases.expected(),
                self.head_after.saturating_sub(self.head_before),
                self.head_before,
                self.head_after
            ),
        )?;
        let buckets = self.phases.buckets();
        match &self.rows {
            None => line(f, "rows unavailable: the query failed".to_owned())?,
            Some(rows) => {
                line(
                    f,
                    format!(
                        "rows above the first head: {} (seq {} to {}), head after both servers stopped: {}",
                        rows.count, rows.min_seq, rows.max_seq, rows.head
                    ),
                )?;
                for (i, (name, ..)) in buckets.iter().enumerate() {
                    let count = rows.by_bucket.get(i).copied().unwrap_or(0);
                    let phase = i.checked_sub(1).and_then(|i| self.phases.phases.get(i));
                    match phase {
                        Some(phase) => line(
                            f,
                            format!("{name}: {count} rows of {} expected", phase.expected),
                        )?,
                        None if count > 0 => line(f, format!("{name}: {count} rows"))?,
                        None => {}
                    }
                }
            }
        }
        for (i, (errors, gap)) in self.servers.iter().enumerate() {
            let log = gap.as_ref().map_or("log complete".to_owned(), |gap| {
                format!("log INCOMPLETE: {gap}")
            });
            line(
                f,
                format!(
                    "server {i}: {log}; {} journal errors, {} of them losses in the measured phases",
                    errors.len(),
                    self.lost(i)
                ),
            )?;
            // Each kind's count in every phase; the last slot is for lines with no readable time.
            let mut kinds: BTreeMap<(bool, &str), Vec<u64>> = BTreeMap::new();
            for error in errors {
                let bucket = error.at.map_or(buckets.len(), |at| self.phases.bucket(at));
                let counts = kinds.entry((!error.lost, &error.kind));
                counts.or_insert_with(|| vec![0; buckets.len() + 1])[bucket] += 1;
            }
            for ((lossless, kind), counts) in kinds {
                let names = buckets.iter().map(|b| b.0).chain(["unknown time"]);
                let by_phase: Vec<String> = names
                    .zip(counts)
                    .filter(|(_, count)| *count > 0)
                    .map(|(name, count)| format!("{name} {count}"))
                    .collect();
                let note = if lossless { " (loses no entry)" } else { "" };
                line(
                    f,
                    format!("server {i}: {kind}{note}: {}", by_phase.join(", ")),
                )?;
            }
        }
        line(f, self.reading())
    }
}

mod tests {
    use std::io::{self, Read};
    use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
    use std::sync::mpsc;

    use serde_json::json;

    use super::*;
    use crate::exit_backends::fixture::{
        ENV_SOFTHSM_CHILD, SharedPgDeployment, run_with_isolated_softhsm,
    };
    use crate::support::hosted::{LogReader, data};

    const LOCKED: &str = "2026-12-20T00:00:01.500000Z ERROR serve_inner: umbel::host::journal_redact: journal: WORKSPACE_LOCK_TIMEOUT: The workspace lock was not taken within 5000 ms (command plugin-list, trace 4bf92f3577b34da6a3ce929d0e0e4736)";

    fn at(seconds: i64) -> i64 {
        parse_instant("2026-12-20T00:00:00Z").unwrap() + seconds * 1000
    }

    /// A warm-up of 2 at second 1, bursts of 4 at seconds 2 and 3, over at second 4.
    fn phases() -> Phases {
        let mut phases = Phases::starting("warm-up", 2, at(1));
        phases.next("burst 1".to_owned(), 4, at(2));
        phases.next("burst 2".to_owned(), 4, at(3));
        phases.end(at(4));
        phases
    }

    fn log(lines: &[&str], gap: Option<&str>) -> DrainedLog {
        DrainedLog {
            lines: lines.iter().map(|&line| line.to_owned()).collect(),
            gap: gap.map(str::to_owned),
        }
    }

    /// The report of `count` rows above head 100, all but the warm-up's in burst 1.
    fn report(count: u64, logs: &[DrainedLog]) -> String {
        let rows = Rows::parse(&format!(
            "{count}|101|{}|{}|0|2|{}|0|0",
            100 + count,
            100 + count,
            count - 2
        ));
        Evidence::new(phases(), 100, 100 + count, rows, logs).to_string()
    }

    fn drained(stream: impl Read + Send + 'static, within: Duration) -> DrainedLog {
        let mut reader = LogReader::default();
        reader.start(stream, mpsc::channel().0);
        reader.drain(within)
    }

    fn has(report: &str, line: &str) {
        assert!(report.contains(line), "expected `{line}` in:\n{report}");
    }

    #[test]
    fn a_count_that_is_met_reports_no_missing_row() {
        let text = report(10, &[log(&[], None), log(&[], None)]);
        has(
            &text,
            "expected at least 10 entries, head advanced 10 (before=100, after=110)",
        );
        has(&text, "no row is missing; 0 losses were logged");
    }

    #[test]
    fn a_short_count_puts_each_error_on_its_server_and_phase() {
        let later = LOCKED.replace("00:00:01.5", "00:00:02.5");
        let before = LOCKED.replace("00:00:01.5", "00:00:00.5");
        let info = LOCKED.replace("ERROR", "INFO");
        let lossless = "2026-12-20T00:00:02Z ERROR umbel::host::journal_redact: journal: a sealed result's metadata was no longer kept; its event names no changes";
        let text = report(
            8,
            &[
                log(&[&before, &info, lossless], None),
                log(
                    &["umbel listening on https://127.0.0.1:1/", LOCKED, &later],
                    None,
                ),
            ],
        );
        has(
            &text,
            "rows above the first head: 8 (seq 101 to 108), head after both servers stopped: 108",
        );
        has(&text, "warm-up: 2 rows of 2 expected");
        has(&text, "burst 1: 6 rows of 4 expected");
        has(&text, "burst 2: 0 rows of 4 expected");
        has(
            &text,
            "server 0: log complete; 2 journal errors, 0 of them losses in the measured phases",
        );
        has(
            &text,
            "server 0: WORKSPACE_LOCK_TIMEOUT: before warm-up 1\n",
        );
        has(
            &text,
            "server 0: a sealed result's metadata (loses no entry): burst 1 1\n",
        );
        has(
            &text,
            "server 1: log complete; 2 journal errors, 2 of them losses in the measured phases",
        );
        has(
            &text,
            "server 1: WORKSPACE_LOCK_TIMEOUT: warm-up 1, burst 1 1\n",
        );
        has(
            &text,
            "2 entries missing, 2 losses logged: the counts agree",
        );
    }

    #[test]
    fn more_errors_than_missing_rows_are_reported() {
        let text = report(9, &[log(&[LOCKED, LOCKED], None), log(&[LOCKED], None)]);
        has(
            &text,
            "1 entries missing, 3 losses logged: 2 losses unmatched",
        );
    }

    #[test]
    fn missing_rows_beyond_the_errors_are_reported() {
        let text = report(7, &[log(&[LOCKED], None), log(&[], None)]);
        has(
            &text,
            "3 entries missing, 1 losses logged: 2 missing entries unmatched",
        );
    }

    #[test]
    fn an_incomplete_log_or_unread_rows_draw_no_conclusion() {
        let text = report(
            7,
            &[
                log(&[LOCKED], None),
                log(&[], Some("its end was not reached")),
            ],
        );
        has(
            &text,
            "server 0: log complete; 1 journal errors, 1 of them losses in the measured phases",
        );
        has(
            &text,
            "server 1: log INCOMPLETE: its end was not reached; 0 journal errors, 0 of them losses",
        );
        has(
            &text,
            "3 entries missing, 1 losses logged: a log is incomplete",
        );
        let text = Evidence::new(phases(), 100, 107, None, &[log(&[LOCKED], None)]).to_string();
        has(&text, "rows unavailable: the query failed");
        has(&text, "the rows could not be read");
    }

    #[test]
    fn errors_outside_the_measured_phases_match_no_missing_row() {
        let after = LOCKED.replace("00:00:01.5", "00:00:04.5");
        let unknown = LOCKED.replace("2026-12-20T00:00:01.500000Z", "\u{fffd}");
        let text = report(9, &[log(&[&after, &unknown], None), log(&[], None)]);
        has(
            &text,
            "server 0: WORKSPACE_LOCK_TIMEOUT: after the last burst 1, unknown time 1\n",
        );
        has(
            &text,
            "1 entries missing, 0 losses logged: 1 missing entries unmatched",
        );
    }

    #[test]
    fn an_error_is_shown_by_kind_and_never_by_its_text() {
        const WITHHELD: &str = "unrecognised error (text withheld)";
        for (message, shown) in [
            (
                "i/o: postgresql error 57P01: hunter 123456 (command plugin-list, trace 4bf9)",
                "postgresql error 57P01",
            ),
            (
                "invalid state request: postgresql error 25006: hunter",
                "postgresql error 25006",
            ),
            (
                "state backend unavailable (command plugin-list, trace 4bf9)",
                "state backend unavailable",
            ),
            ("postgresql error hunter: 123456", WITHHELD),
            (
                "connect postgres://umbel:hunter@db:5432 {\"command\":\"x\"}",
                WITHHELD,
            ),
        ] {
            assert_eq!(kind(message), shown);
        }
    }

    #[test]
    fn a_log_is_read_past_bytes_that_are_not_utf8() {
        let mut bytes = b"\xff\xfe not text\r\n".to_vec();
        bytes.extend_from_slice(LOCKED.as_bytes());
        let log = drained(io::Cursor::new(bytes), DRAIN);
        assert_eq!(log.gap, None);
        assert_eq!(log.lines, ["\u{fffd}\u{fffd} not text", LOCKED]);
        assert!(journal_error(&log.lines[1]).unwrap().lost);
    }

    #[test]
    fn a_log_that_fails_or_never_ends_is_incomplete() {
        struct Fails;
        impl Read for Fails {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::ConnectionReset.into())
            }
        }
        let first = io::Cursor::new(b"kept\npart".to_vec());
        let log = drained(first.chain(Fails), DRAIN);
        assert_eq!(log.lines, ["kept", "part"]);
        assert_eq!(log.gap.unwrap(), "reading it failed (ConnectionReset)");

        let (open, _writer) = io::pipe().unwrap();
        let log = drained(open, Duration::from_millis(50));
        assert_eq!(log.gap.unwrap(), "its end was not reached");
    }

    /// The parent of the isolated-SoftHSM child prints only throughput lines from a child that
    /// passes; from one that fails, as a short count does, the report must reach its own failure.
    #[test]
    fn the_report_reaches_the_isolated_softhsm_parents_failure() {
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            run_with_isolated_softhsm(
                "exit_backends::journal_report::tests::the_report_reaches_the_isolated_softhsm_parents_failure",
                |_| {
                    // Shown in a passing `--nocapture` run too, so it says what it is.
                    let text = report(9, &[log(&[], None), log(&[LOCKED], None)]);
                    eprintln!("{}", text.replace("JOURNAL:", "JOURNAL (synthetic):"));
                    panic!("expected at least 10 journaled commands");
                },
            );
        }));
        let failure = outcome.expect_err("the child fails");
        if std::env::var_os(ENV_SOFTHSM_CHILD).is_some() {
            resume_unwind(failure);
        }
        let text = failure.downcast_ref::<String>().expect("a message");
        has(
            text,
            "UMBEL_EXIT_BACKENDS_JOURNAL (synthetic): server 1: log complete; 1 journal errors, 1 of them losses",
        );
        has(
            text,
            "UMBEL_EXIT_BACKENDS_JOURNAL (synthetic): 1 entries missing, 1 losses logged: the counts agree",
        );
        has(text, "expected at least 10 journaled commands");
    }

    /// Against two real servers: an append PostgreSQL refuses leaves the command successful (D66),
    /// adds no row, and is reported against the server that logged it.
    #[test]
    fn a_refused_append_succeeds_adds_no_row_and_is_put_on_its_server() {
        run_with_isolated_softhsm(
            "exit_backends::journal_report::tests::a_refused_append_succeeds_adds_no_row_and_is_put_on_its_server",
            |hsm| {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .unwrap();
                rt.block_on(async {
                    let reads = "\n[journal]\nreads = \"all\"\n";
                    let mut deployment = SharedPgDeployment::start(
                        hsm,
                        &["sources", "knowledge", "memory", "hold"],
                        "",
                        reads,
                        &[],
                        &[],
                        None,
                    )
                    .await;
                    let ada = deployment.login_token("ada").await;
                    let sql = |text: &str| {
                        let content = &deployment.content;
                        content.run_sql_tcp(content.superuser(), text).unwrap()
                    };
                    // Only `@state` has a journal table.
                    let schema = sql(
                        "SELECT schemaname FROM pg_catalog.pg_tables WHERE tablename = 'journal';",
                    );
                    let head = || -> u64 {
                        sql(&format!(
                            "SELECT journal_seq FROM \"{schema}\".head WHERE id = 1;"
                        ))
                        .parse()
                        .unwrap()
                    };
                    let list = async |server: usize| {
                        // `data` asserts that the command succeeded.
                        data(&deployment.direct(server), &ada, "plugin-list", json!({})).await;
                    };

                    let before = head();
                    let mut phases = Phases::starting("warm-up", 2, now_ms());
                    list(0).await;
                    assert_eq!(head(), before + 1);
                    sql(&format!(
                        "CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS \
                         $$ BEGIN RAISE EXCEPTION 'refused, pin 123456 hunter'; END $$; \
                         CREATE TRIGGER refuse BEFORE INSERT ON \"{schema}\".journal \
                         FOR EACH ROW EXECUTE FUNCTION public.refuse();"
                    ));
                    list(1).await;
                    assert_eq!(head(), before + 1, "a refused append adds no row");
                    sql(&format!("DROP TRIGGER refuse ON \"{schema}\".journal;"));
                    phases.next("burst 1".to_owned(), 1, now_ms());
                    list(1).await;
                    phases.end(now_ms());
                    let after = head();
                    assert_eq!(after, before + 2);

                    let text = collect(
                        &mut deployment.servers,
                        &deployment.content,
                        &schema,
                        phases,
                        before,
                        after,
                    )
                    .to_string();
                    has(&text, "expected at least 3 entries, head advanced 2 ");
                    has(
                        &text,
                        &format!(
                            "rows above the first head: 2 (seq {} to {after})",
                            before + 1
                        ),
                    );
                    has(&text, "warm-up: 1 rows of 2 expected");
                    has(&text, "burst 1: 1 rows of 1 expected");
                    has(
                        &text,
                        "server 0: log complete; 0 journal errors, 0 of them losses",
                    );
                    has(
                        &text,
                        "server 1: log complete; 1 journal errors, 1 of them losses",
                    );
                    has(&text, "server 1: postgresql error P0001: warm-up 1\n");
                    has(
                        &text,
                        "1 entries missing, 1 losses logged: the counts agree",
                    );
                    let content = &deployment.content;
                    for secret in [
                        ada.as_str(),
                        "123456",
                        "hunter",
                        content.runtime().password(),
                        content.superuser().password(),
                    ] {
                        assert!(!text.contains(secret), "the report holds a secret");
                    }
                });
            },
        );
    }
}
