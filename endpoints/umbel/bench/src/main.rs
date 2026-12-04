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
use umbel_bench::BenchError;
use umbel_bench::ask_run::{self, AskTally};
use umbel_bench::dataset::{self, Loaded, Units};
use umbel_bench::driver::{self, run_question};
use umbel_bench::gate::{self, GateRecord, GateSource, Meaning};
use umbel_bench::heldout::{self, HeldOutRun, RUN_FORMAT};
use umbel_bench::ideas_run::{self, IdeasTally};
use umbel_bench::models::{CheckedModel, ModelPin, ModelPins};
use umbel_bench::perspectrum::Perspectrum;
use umbel_bench::pins::{DatasetPin, Pins, default_cache_dir, sha256_file, verify_file};
use umbel_bench::probes::{self, Target};
use umbel_bench::run::{self, Row, RunOptions, Side, Stamp, Tally};
use umbel_bench::score::HostCounts;
use umbel_bench::split::{self, SplitFile, SplitSpec};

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
    /// Run a split side through a built umbel-first-party and write the report to the cache
    /// directory: memory-recall for longmemeval-s, one fresh workspace per question; and
    /// ideas-match for paws-wiki and tapaco-en, and ideas-ask for perspectrum, one fresh workspace
    /// for the side.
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
        /// Dev only: run the first this many dev questions, pairs or claims, for a quick look.
        #[arg(long, visible_alias = "max-pairs")]
        max_questions: Option<usize>,
        /// ideas-match only: measure `fused` with this model of models.toml. Dev measures the
        /// model's gate and keeps it; held-out is served by dev's gate. --umbel must be built with
        /// `--features embed-static`.
        #[arg(long)]
        model: Option<String>,
    },
    /// Write a store-records-eval probes file from labelled pairs in the format of phase 0 of the
    /// Ideas plan and a map from each statement's own id to its stored record. Every path lies
    /// outside a git checkout; prints counts only.
    ProbesWrite {
        /// The labelled pairs, one JSON object a line (`pair`, `a`, `label`, `stratum`).
        #[arg(long)]
        pairs: PathBuf,
        /// One JSON object from each statement's own id to its stored record id.
        #[arg(long)]
        records: PathBuf,
        /// Where to write the probes file.
        #[arg(long)]
        out: PathBuf,
        /// Read only the pairs of this stratum, such as `cross-source`.
        #[arg(long)]
        stratum: Option<String>,
        /// The space the probes are scored in.
        #[arg(long)]
        space: String,
        /// The plugin instance whose kind is scored.
        #[arg(long, default_value = "ideas")]
        plugin: String,
        /// The declared record kind scored.
        #[arg(long, default_value = "wording")]
        kind: String,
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
    /// The dataset's file, given once for each pinned file in dataset-list's order. Defaults to
    /// `$XDG_CACHE_HOME/umbel-bench/<dataset>/<file>` for each.
    #[arg(long)]
    data: Vec<PathBuf>,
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
        Command::ProbesWrite {
            pairs,
            records,
            out,
            stratum,
            space,
            plugin,
            kind,
        } => {
            let target = Target {
                space,
                plugin,
                kind,
            };
            probes::write_phase0(&pairs, &records, &out, &target, stratum.as_deref())
        }
        Command::DatasetList => Ok(dataset_list(&pins)),
        Command::DatasetVerify(args) => {
            let (dataset, paths) = resolve(&pins, &args)?;
            let files = dataset
                .files
                .iter()
                .zip(&paths)
                .map(|(pin, path)| verify_file(path, pin))
                .collect::<Result<Vec<_>, _>>()?;
            if let [file] = files.as_slice() {
                return Ok(json!({ "dataset": dataset.id, "file": file }));
            }
            Ok(json!({ "dataset": dataset.id, "files": files, "digest": dataset.digest() }))
        }
        Command::SplitCut { data, out } => {
            let (dataset, paths) = resolve(&pins, &data)?;
            let loaded = dataset::load(dataset, &paths)?;
            let spec = split::current(&dataset.id)?;
            let text = loaded.cut(spec)?.to_json()?;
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
            let (dataset, paths) = resolve(&pins, &args)?;
            let loaded = dataset::load(dataset, &paths)?;
            let spec = split::current(&dataset.id)?;
            let committed = split::committed(spec)?;
            loaded.check(&committed)?;
            if loaded.cut(spec)?.to_json()? != spec.committed {
                return Err(BenchError::new(
                    "SPLIT_NOT_REPRODUCED",
                    format!("a fresh cut of {} differs from {}", dataset.id, spec.path),
                    "Restore the committed split file; a changed method is a new split version",
                ));
            }
            let mut checked = json!({
                "dataset": dataset.id,
                "split": spec.path,
                "dev": committed.dev.len(),
                "heldOut": committed.held_out.len(),
                "reproduced": true,
            });
            if !matches!(loaded.units, Units::LongMemEval(_)) {
                checked["sharedSentences"] = json!(0);
            }
            Ok(checked)
        }
        Command::Run {
            data,
            umbel,
            split,
            show_failures,
            max_questions,
            model,
        } => {
            let options = RunOptions {
                side: match split {
                    SplitArg::Dev => Side::Dev,
                    SplitArg::HeldOut => Side::HeldOut,
                },
                show_failures,
                max_questions,
            };
            run_benchmark(&pins, &data, &umbel, options, model.as_deref())
        }
    }
}

/// The `run` command: checks, the held-out record, the side's run, and the report.
fn run_benchmark(
    pins: &Pins,
    args: &DataArgs,
    umbel: &Path,
    options: RunOptions,
    model: Option<&str>,
) -> Result<Value, BenchError> {
    run::check_options(&options)?;
    let pin = model.map(|id| model_pin(id, &args.dataset)).transpose()?;
    let binary = driver::check_binary(umbel)?;
    let (dataset, paths) = resolve(pins, args)?;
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

    let loaded = dataset::load(dataset, &paths)?;
    let committed = split::committed(spec)?;
    loaded.check(&committed)?;
    let command = match loaded.units {
        Units::LongMemEval(_) => run::COMMAND,
        Units::Paws { .. } | Units::Tapaco(_) => ideas_run::COMMAND,
        Units::Perspectrum(_) => ask_run::COMMAND,
    };
    let (binary_sha256, _) = sha256_file(&binary).map_err(|error| {
        BenchError::new(
            "UMBEL_NOT_FOUND",
            format!("{} could not be read: {error}", binary.display()),
            "Pass the built umbel-first-party binary with --umbel",
        )
    })?;
    let model = pin.as_ref().map(checked_model).transpose()?;
    let mut stamp = Stamp {
        commit: checkout.as_ref().map(|checkout| checkout.commit.clone()),
        dirty: checkout.as_ref().map(|checkout| checkout.dirty),
        binary_sha256,
        dataset_sha256: loaded.digest.clone(),
        split_version: spec.version,
        started_at: run::rfc3339(SystemTime::now()),
        finished_at: String::new(),
        show_failures: options.show_failures,
        after_failures_read: false,
    };
    let dev_gate = match (&model, options.side) {
        (Some(model), Side::HeldOut) => {
            let record = gate::read(&gate::gate_path(&cache, spec.version, &model.pin))?;
            record.check(spec, &loaded.digest, &model.pin, &stamp.binary_sha256)?;
            Some(record)
        }
        _ => None,
    };
    let meaning = model
        .as_ref()
        .map(|model| {
            GateSource::for_side(options.side, &committed, dev_gate.as_ref())
                .map(|gate| Meaning { model, gate })
        })
        .transpose()?;
    if let Some(meaning) = &meaning {
        ideas_run::check_meaning(&binary, meaning)?;
    }
    let recorded = match options.side {
        Side::HeldOut => Some(begin_held_out(
            &cache,
            spec,
            command,
            model.as_ref().map(|model| model.pin.id.clone()),
            &mut stamp,
        )?),
        Side::Dev => None,
    };

    let report = match &loaded.units {
        Units::LongMemEval(_) => recall_run(&binary, &loaded, &committed, options, stamp, dataset)?,
        Units::Perspectrum(data) => ask(&binary, data, &committed, options, stamp)?,
        Units::Paws { .. } | Units::Tapaco(_) => {
            let (report, gate) = match_run(
                &binary,
                &loaded,
                &committed,
                options,
                stamp,
                meaning.as_ref(),
            )?;
            // A part of dev is a quick look, and not what held-out is gated on.
            if let (Some(model), Some(gate), None) = (&model, gate, options.max_questions)
                && options.side == Side::Dev
            {
                let path = gate::gate_path(&cache, spec.version, &model.pin);
                gate::write(&path, &gate)?;
            }
            report
        }
    };
    let written = run::write_report(&cache, options.side, &report)?;
    let mut summary = run::summary(&report, &written);
    if let Some(recorded) = recorded {
        summary["heldOutRecord"] = recorded;
    }
    Ok(summary)
}

/// Appends the held-out run's line before anything runs, so a run that stops part-way is
/// recorded too, and marks the stamp when failures were read on this split version or on one it
/// was cut inside.
fn begin_held_out(
    cache: &Path,
    spec: &SplitSpec,
    command: &str,
    model: Option<String>,
    stamp: &mut Stamp,
) -> Result<Value, BenchError> {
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
        dataset: spec.dataset.to_owned(),
        split_version: spec.version,
        command: command.to_owned(),
        commit: stamp.commit.clone().unwrap_or_default(),
        binary_sha256: stamp.binary_sha256.clone(),
        dataset_sha256: stamp.dataset_sha256.clone(),
        model,
        show_failures: stamp.show_failures,
        started_at: stamp.started_at.clone(),
    };
    // Failures read on a version this split was cut inside were read on its held-out units too.
    let mut earlier = Vec::new();
    let mut within = spec.within;
    while let Some(next) = within {
        earlier.push((
            next.earlier.version,
            heldout::marker_path(cache, next.earlier.version),
        ));
        within = next.earlier.within;
    }
    let begun = heldout::begin_within(
        &text,
        &runs_path,
        &heldout::marker_path(cache, spec.version),
        &earlier,
        &record,
    )?;
    stamp.after_failures_read = begun.after_failures_read;
    Ok(json!({
        "file": runs_path,
        "lineSha256": begun.line_sha256,
        "next": "Commit held-out-runs.jsonl with this lineSha256 appended to RECORDED in \
                 tests/it/held_out_record.rs: the next held-out run refuses the tree until the \
                 line is committed, and that test refuses a line whose SHA-256 is not there",
    }))
}

/// The `memory-recall` run: one fresh workspace per question of the side.
fn recall_run(
    binary: &Path,
    loaded: &Loaded,
    committed: &SplitFile,
    options: RunOptions,
    mut stamp: Stamp,
    dataset: &DatasetPin,
) -> Result<Value, BenchError> {
    let Units::LongMemEval(questions) = &loaded.units else {
        return Err(BenchError::new(
            "DATASET_NO_DRIVER",
            "memory-recall runs on longmemeval-s",
            "Use longmemeval-s",
        ));
    };
    let side: HashSet<&str> = match options.side {
        Side::Dev => &committed.dev,
        Side::HeldOut => &committed.held_out,
    }
    .iter()
    .map(String::as_str)
    .collect();
    let mut chosen: Vec<&umbel_bench::longmemeval::Question> = questions
        .iter()
        .filter(|question| side.contains(question.question_id.as_str()))
        .collect();
    chosen.sort_by(|a, b| a.question_id.cmp(&b.question_id));
    let plan = run::plan(&chosen, options.max_questions);
    let limit = plan.scored.len();
    let mut rows = Vec::with_capacity(limit);
    let mut counts = HostCounts::default();
    for (done, question) in plan.scored.iter().enumerate() {
        let outcome = run_question(binary, question)?;
        counts.merge(&outcome.counts);
        rows.push(Row::of(question, &outcome));
        eprintln!("umbel-bench: {}/{limit} questions", done + 1);
    }
    stamp.finished_at = run::rfc3339(SystemTime::now());
    Ok(run::report(&Tally {
        dataset: &dataset.id,
        side: options.side,
        stamp,
        on_side: plan.on_side,
        abstentions: plan.abstentions,
        not_run: plan.not_run,
        rows,
        counts,
    }))
}

/// The `ideas-ask` run: one fresh workspace for the side, whose haystack is every perspective its
/// claims are labelled with.
fn ask(
    binary: &Path,
    data: &Perspectrum,
    committed: &SplitFile,
    options: RunOptions,
    mut stamp: Stamp,
) -> Result<Value, BenchError> {
    let side: HashSet<&str> = match options.side {
        Side::Dev => &committed.dev,
        Side::HeldOut => &committed.held_out,
    }
    .iter()
    .map(String::as_str)
    .collect();
    let mut claims = data.side(&side);
    let on_side = claims.len();
    claims.truncate(options.max_questions.unwrap_or(on_side));
    let outcome = ask_run::run_side(binary, data, &claims, &mut |done| {
        eprintln!("umbel-bench: {done}");
    })?;
    stamp.finished_at = run::rfc3339(SystemTime::now());
    Ok(ask_run::report(&AskTally {
        dataset: &committed.dataset,
        side: options.side,
        stamp,
        on_side,
        not_run: on_side - claims.len(),
        outcome,
    }))
}

/// The pinned model `id`, for a dataset of pairs. Reads no file, so a wrong flag is refused first.
fn model_pin(id: &str, dataset: &str) -> Result<ModelPin, BenchError> {
    if ["longmemeval-s", "perspectrum"].contains(&dataset) {
        return Err(BenchError::new(
            "FLAG_NOT_APPLICABLE",
            "--model applies to ideas-match: memory-recall and ideas-ask have no meaning lane",
            format!("Leave out --model with {dataset}"),
        ));
    }
    ModelPins::builtin()?.model(id).cloned()
}

/// The model, its files checked.
fn checked_model(pin: &ModelPin) -> Result<CheckedModel, BenchError> {
    let dir = pin.default_dir().ok_or_else(|| {
        BenchError::new(
            "DATASET_PATH_UNKNOWN",
            "neither XDG_CACHE_HOME nor HOME gives an absolute cache directory",
            "Set XDG_CACHE_HOME to an absolute directory",
        )
    })?;
    pin.check(&dir)
}

/// The `ideas-match` run: one fresh workspace for the side, whose haystack is every side A. With a
/// model on dev, the gate it measured comes back too.
fn match_run(
    binary: &Path,
    loaded: &Loaded,
    committed: &SplitFile,
    options: RunOptions,
    mut stamp: Stamp,
    meaning: Option<&Meaning<'_>>,
) -> Result<(Value, Option<GateRecord>), BenchError> {
    let pairs = loaded.pairs(committed, options.side).unwrap_or_default();
    let keep = options
        .max_questions
        .unwrap_or(pairs.len())
        .min(pairs.len());
    let chosen: Vec<&umbel_bench::pairs::Pair> = pairs[..keep].iter().collect();
    let outcome = ideas_run::run_side_with(binary, &chosen, meaning, &mut |done| {
        eprintln!("umbel-bench: {done}");
    })?;
    stamp.finished_at = run::rfc3339(SystemTime::now());
    let model = meaning.map(|meaning| &meaning.model.pin);
    let gate = match (&outcome.gate, model) {
        (Some(gate), Some(model)) if gate.measured_here => Some(GateRecord::new(
            split::current(&committed.dataset)?,
            model,
            &stamp,
            gate.report.clone(),
        )),
        _ => None,
    };
    let report = ideas_run::report(&IdeasTally {
        dataset: &committed.dataset,
        side: options.side,
        stamp,
        on_side: pairs.len(),
        not_run: pairs.len() - keep,
        model,
        outcome,
    });
    Ok((report, gate))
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
                    let mut entry = json!({
                        "name": file.name,
                        "url": file.url,
                        "size": file.size,
                        "sha256": file.sha256,
                        "cachePath": default_cache_dir(&dataset.id).map(|dir| dir.join(&file.name)),
                    });
                    if let Some(from) = &file.from {
                        entry["from"] = json!({
                            "name": from.name,
                            "size": from.size,
                            "sha256": from.sha256,
                            "how": from.how,
                        });
                    }
                    entry
                })
                .collect();
            json!({
                "id": dataset.id,
                "title": dataset.title,
                "licence": dataset.licence,
                "licenceSource": dataset.licence_source,
                "unit": dataset.unit,
                "units": dataset.units,
                "digest": dataset.digest(),
                "files": files,
            })
        })
        .collect();
    json!({ "datasets": datasets })
}

/// The dataset `args` names and a path for each of its pinned files: `--data`, given once per
/// file in `datasets.toml`'s order, or each file's place in the cache directory.
fn resolve<'a>(
    pins: &'a Pins,
    args: &DataArgs,
) -> Result<(&'a DatasetPin, Vec<PathBuf>), BenchError> {
    let dataset = pins.dataset(&args.dataset)?;
    let names: Vec<&str> = dataset
        .files
        .iter()
        .map(|file| file.name.as_str())
        .collect();
    if !args.data.is_empty() {
        if args.data.len() != dataset.files.len() {
            return Err(BenchError::new(
                "DATASET_FILES_MISMATCH",
                format!(
                    "--data was given {} times, and `{}` pins {} files",
                    args.data.len(),
                    dataset.id,
                    dataset.files.len()
                ),
                format!(
                    "Pass --data once for each file, in this order: {}",
                    names.join(", ")
                ),
            ));
        }
        return Ok((dataset, args.data.clone()));
    }
    let dir = default_cache_dir(&dataset.id).ok_or_else(|| {
        BenchError::new(
            "DATASET_PATH_UNKNOWN",
            "neither XDG_CACHE_HOME nor HOME gives an absolute cache directory",
            "Pass the downloaded file's path with --data",
        )
    })?;
    Ok((dataset, names.iter().map(|name| dir.join(name)).collect()))
}
