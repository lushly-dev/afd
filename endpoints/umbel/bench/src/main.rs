//! `umbel-bench`: checks the pinned public datasets, cuts and checks the committed splits, and
//! runs a split side through a built Umbel's served commands.
//!
//! Every command prints one JSON object to stdout, `{"success": true, "data": ...}` or
//! `{"success": false, "error": {"code", "message", "suggestion"}}`. It exits 1 on a refusal and
//! 2 on a usage error (`USAGE_INVALID`); `--help` and `--version` print text, as clap writes them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::SystemTime;

use clap::{Parser, Subcommand, ValueEnum};
use serde_json::{Value, json};
use umbel_bench::driver::{self, run_question};
use umbel_bench::heldout::{self, HeldOutRun, RUN_FORMAT};
use umbel_bench::pins::{DatasetPin, Pins, default_cache_dir, sha256_file, verify_file};
use umbel_bench::run::{self, Row, RunOptions, Side, Stamp, Tally};
use umbel_bench::score::HostCounts;
use umbel_bench::split::{self, SplitFile, Unit};
use umbel_bench::{BenchError, longmemeval};

#[derive(Parser)]
#[command(
    name = "umbel-bench",
    version,
    about = "A retrieval benchmark for Umbel on public data"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List the pinned datasets, with each file's URL, licence, size and SHA-256.
    DatasetList,
    /// Check a downloaded dataset file against its pin.
    DatasetVerify(DataArgs),
    /// Cut the dataset's current split (its highest version in SPLITS) from its pinned file and
    /// print it, or write it to --out.
    SplitCut {
        #[command(flatten)]
        data: DataArgs,
        /// Where to write the split file. Without it the split is printed.
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// Check that the committed split covers the pinned file and equals a fresh cut of it.
    SplitCheck(DataArgs),
    /// Run a split side through a built umbel-first-party's memory-capture and memory-recall,
    /// one fresh workspace per question, and write the report to the cache directory.
    Run {
        #[command(flatten)]
        data: DataArgs,
        /// The built umbel-first-party binary, such as target/release/umbel-first-party.
        #[arg(long)]
        umbel: PathBuf,
        /// The split side. Held-out refuses a dirty tree and records the run in
        /// held-out-runs.jsonl.
        #[arg(long, value_enum, default_value_t = SplitArg::Dev)]
        split: SplitArg,
        /// Held-out only: list each question's rank. Every later held-out report on this split
        /// version says it came after failures were read.
        #[arg(long)]
        show_failures: bool,
        /// Dev only: run the first this many dev questions, for a quick look.
        #[arg(long)]
        max_questions: Option<usize>,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum SplitArg {
    Dev,
    HeldOut,
}

#[derive(clap::Args)]
struct DataArgs {
    /// The dataset's id in datasets.toml, such as `longmemeval-s`.
    #[arg(long)]
    dataset: String,
    /// The downloaded file. Defaults to `$XDG_CACHE_HOME/umbel-bench/<dataset>/<file>`.
    #[arg(long)]
    data: Option<PathBuf>,
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error)
            if matches!(
                error.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            ) =>
        {
            error.exit()
        }
        Err(error) => {
            // clap's text up to its usage block: the error and what it names, on one line.
            let text = error.to_string();
            let message: Vec<&str> = text
                .lines()
                .take_while(|line| !line.trim().is_empty())
                .map(str::trim)
                .collect();
            let message = match error.kind() {
                // A bare `umbel-bench`: clap's text is the whole help, not an error.
                clap::error::ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand => {
                    "a command is required".to_owned()
                }
                _ => message.join(" ").trim_start_matches("error: ").to_owned(),
            };
            let usage = BenchError::new(
                "USAGE_INVALID",
                message,
                "Run `umbel-bench --help`, or `umbel-bench <command> --help`",
            );
            println!("{}", json!({ "success": false, "error": usage }));
            return ExitCode::from(2);
        }
    };
    let result = run(cli.command);
    let (body, code) = match result {
        Ok(data) => (json!({ "success": true, "data": data }), ExitCode::SUCCESS),
        Err(error) => (
            json!({ "success": false, "error": error }),
            ExitCode::FAILURE,
        ),
    };
    println!("{body}");
    code
}

fn run(command: Command) -> Result<Value, BenchError> {
    let pins = Pins::builtin()?;
    match command {
        Command::DatasetList => Ok(dataset_list(&pins)),
        Command::DatasetVerify(args) => {
            let (dataset, path) = resolve(&pins, &args)?;
            let verified = verify_file(&path, dataset.single_file()?)?;
            Ok(json!({ "dataset": dataset.id, "file": verified }))
        }
        Command::SplitCut { data, out } => {
            let (dataset, path) = resolve(&pins, &data)?;
            let (sha256, units) = load_units(dataset, &path)?;
            let spec = split::current(&dataset.id)?;
            let text = split::cut(spec, &sha256, &units)?.to_json()?;
            match out {
                None => Ok(json!({ "split": serde_json::from_str::<Value>(&text).ok() })),
                Some(out) => {
                    std::fs::write(&out, &text).map_err(|error| {
                        BenchError::new(
                            "SPLIT_UNWRITABLE",
                            format!("{} could not be written: {error}", out.display()),
                            "Choose a writable path for --out",
                        )
                    })?;
                    Ok(json!({ "written": out, "version": spec.version }))
                }
            }
        }
        Command::SplitCheck(args) => {
            let (dataset, path) = resolve(&pins, &args)?;
            let (sha256, units) = load_units(dataset, &path)?;
            let spec = split::current(&dataset.id)?;
            let committed = SplitFile::parse(spec.committed)?;
            let ids: Vec<&str> = units.iter().map(|unit| unit.id.as_str()).collect();
            committed.check_covers(&sha256, &ids)?;
            if split::cut(spec, &sha256, &units)?.to_json()? != spec.committed {
                return Err(BenchError::new(
                    "SPLIT_NOT_REPRODUCED",
                    format!("a fresh cut of {} differs from {}", dataset.id, spec.path),
                    "Restore the committed split file; a changed method is a new split version",
                ));
            }
            Ok(json!({
                "dataset": dataset.id,
                "split": spec.path,
                "dev": committed.dev.len(),
                "heldOut": committed.held_out.len(),
                "reproduced": true,
            }))
        }
        Command::Run {
            data,
            umbel,
            split,
            show_failures,
            max_questions,
        } => {
            let options = RunOptions {
                side: match split {
                    SplitArg::Dev => Side::Dev,
                    SplitArg::HeldOut => Side::HeldOut,
                },
                show_failures,
                max_questions,
            };
            run_benchmark(&pins, &data, &umbel, options)
        }
    }
}

/// The `run` command: checks, the held-out record, every question, and the report.
fn run_benchmark(
    pins: &Pins,
    args: &DataArgs,
    umbel: &Path,
    options: RunOptions,
) -> Result<Value, BenchError> {
    run::check_options(&options)?;
    let binary = driver::check_binary(umbel)?;
    let (dataset, path) = resolve(pins, args)?;
    let spec = split::current(&dataset.id)?;
    let cache = default_cache_dir(&dataset.id).ok_or_else(|| {
        BenchError::new(
            "REPORT_UNWRITABLE",
            "neither XDG_CACHE_HOME nor HOME gives an absolute cache directory for the report",
            "Set XDG_CACHE_HOME to an absolute directory",
        )
    })?;
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let checkout = match options.side {
        Side::HeldOut => {
            let checkout = run::checkout(crate_dir)?;
            run::require_clean(&checkout)?;
            Some(checkout)
        }
        Side::Dev => run::checkout(crate_dir).ok(),
    };

    if dataset.id != "longmemeval-s" {
        return Err(BenchError::new(
            "DATASET_NO_DRIVER",
            format!("dataset `{}` has no run yet", dataset.id),
            "Use longmemeval-s",
        ));
    }
    let (verified, questions) = longmemeval::load(&path, dataset.single_file()?)?;
    let committed = SplitFile::parse(spec.committed)?;
    let ids: Vec<&str> = questions.iter().map(|q| q.question_id.as_str()).collect();
    committed.check_covers(&verified.sha256, &ids)?;
    let side: HashSet<&str> = match options.side {
        Side::Dev => &committed.dev,
        Side::HeldOut => &committed.held_out,
    }
    .iter()
    .map(String::as_str)
    .collect();
    let mut chosen: Vec<&longmemeval::Question> = questions
        .iter()
        .filter(|question| side.contains(question.question_id.as_str()))
        .collect();
    chosen.sort_by(|a, b| a.question_id.cmp(&b.question_id));
    let (binary_sha256, _) = sha256_file(&binary).map_err(|error| {
        BenchError::new(
            "UMBEL_NOT_FOUND",
            format!("{} could not be read: {error}", binary.display()),
            "Pass the built umbel-first-party binary with --umbel",
        )
    })?;
    let started_at = run::rfc3339(SystemTime::now());

    let mut after_failures_read = false;
    let mut recorded = None;
    if options.side == Side::HeldOut {
        let runs_path = heldout::runs_path();
        let text = std::fs::read_to_string(&runs_path).map_err(|error| {
            BenchError::new(
                "HELD_OUT_RECORD_INVALID",
                format!("{} could not be read: {error}", runs_path.display()),
                "Run held-out from the checkout the benchmark was built in",
            )
        })?;
        let record = HeldOutRun {
            format: RUN_FORMAT.to_owned(),
            dataset: dataset.id.clone(),
            split_version: spec.version,
            command: run::COMMAND.to_owned(),
            commit: checkout
                .as_ref()
                .map(|checkout| checkout.commit.clone())
                .unwrap_or_default(),
            binary_sha256: binary_sha256.clone(),
            dataset_sha256: verified.sha256.clone(),
            show_failures: options.show_failures,
            started_at: started_at.clone(),
        };
        // Before any question runs, so a run that stops part-way is recorded too.
        let begun = heldout::begin(
            &text,
            &runs_path,
            &heldout::marker_path(&cache, spec.version),
            &record,
        )?;
        after_failures_read = begun.after_failures_read;
        recorded = Some(json!({
            "file": runs_path,
            "lineSha256": begun.line_sha256,
            "next": "Commit held-out-runs.jsonl with this lineSha256 appended to RECORDED in \
                     tests/it/held_out_record.rs: the next held-out run refuses the tree until the \
                     line is committed, and that test refuses a line whose SHA-256 is not there",
        }));
    }

    let plan = run::plan(&chosen, options.max_questions);
    let limit = plan.scored.len();
    let mut rows = Vec::with_capacity(limit);
    let mut counts = HostCounts::default();
    for (done, question) in plan.scored.iter().enumerate() {
        let outcome = run_question(&binary, question)?;
        counts.merge(&outcome.counts);
        rows.push(Row::of(question, &outcome));
        eprintln!("umbel-bench: {}/{limit} questions", done + 1);
    }
    let tally = Tally {
        dataset: &dataset.id,
        side: options.side,
        stamp: Stamp {
            commit: checkout.as_ref().map(|checkout| checkout.commit.clone()),
            dirty: checkout.as_ref().map(|checkout| checkout.dirty),
            binary_sha256,
            dataset_sha256: verified.sha256,
            split_version: spec.version,
            started_at,
            finished_at: run::rfc3339(SystemTime::now()),
            show_failures: options.show_failures,
            after_failures_read,
        },
        on_side: plan.on_side,
        abstentions: plan.abstentions,
        not_run: plan.not_run,
        rows,
        counts,
    };
    let report = run::report(&tally);
    let written = run::write_report(&cache, options.side, &report)?;
    let mut summary = run::summary(&report, &written);
    if let Some(recorded) = recorded {
        summary["heldOutRecord"] = recorded;
    }
    Ok(summary)
}

fn dataset_list(pins: &Pins) -> Value {
    let datasets: Vec<Value> = pins
        .datasets
        .iter()
        .map(|dataset| {
            let files: Vec<Value> = dataset
                .files
                .iter()
                .map(|file| {
                    json!({
                        "name": file.name,
                        "url": file.url,
                        "size": file.size,
                        "sha256": file.sha256,
                        "cachePath": default_cache_dir(&dataset.id).map(|dir| dir.join(&file.name)),
                    })
                })
                .collect();
            json!({
                "id": dataset.id,
                "title": dataset.title,
                "licence": dataset.licence,
                "licenceSource": dataset.licence_source,
                "unit": dataset.unit,
                "units": dataset.units,
                "files": files,
            })
        })
        .collect();
    json!({ "datasets": datasets })
}

fn resolve<'a>(pins: &'a Pins, args: &DataArgs) -> Result<(&'a DatasetPin, PathBuf), BenchError> {
    let dataset = pins.dataset(&args.dataset)?;
    let file = dataset.single_file()?;
    let path = match &args.data {
        Some(path) => path.clone(),
        None => default_cache_dir(&dataset.id)
            .map(|dir| dir.join(&file.name))
            .ok_or_else(|| {
                BenchError::new(
                    "DATASET_PATH_UNKNOWN",
                    "neither XDG_CACHE_HOME nor HOME gives an absolute cache directory",
                    "Pass the downloaded file's path with --data",
                )
            })?,
    };
    Ok((dataset, path))
}

/// Loads the dataset and returns its file's SHA-256 and each unit's id, stratum and group.
fn load_units(dataset: &DatasetPin, path: &Path) -> Result<(String, Vec<Unit>), BenchError> {
    let file = dataset.single_file()?;
    let (verified, units) = match dataset.id.as_str() {
        "longmemeval-s" => {
            let (verified, questions) = longmemeval::load(path, file)?;
            let units = questions
                .into_iter()
                .map(|question| Unit {
                    group: longmemeval::split_group(&question.question_id).to_owned(),
                    id: question.question_id,
                    stratum: question.question_type,
                })
                .collect::<Vec<_>>();
            (verified, units)
        }
        other => {
            return Err(BenchError::new(
                "DATASET_NO_LOADER",
                format!("dataset `{other}` is pinned but has no loader yet"),
                "Use longmemeval-s",
            ));
        }
    };
    if units.len() != dataset.units {
        return Err(BenchError::new(
            "DATASET_INVALID",
            format!(
                "the file holds {} units, and its pin says {}",
                units.len(),
                dataset.units
            ),
            "Fix `units` in datasets.toml together with the file's pin",
        ));
    }
    Ok((verified.sha256, units))
}
