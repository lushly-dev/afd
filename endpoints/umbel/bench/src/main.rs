//! `umbel-bench`: checks the pinned public datasets and cuts and checks the committed splits.
//!
//! Every command prints one JSON object to stdout, `{"success": true, "data": ...}` or
//! `{"success": false, "error": {"code", "message", "suggestion"}}`. It exits 1 on a refusal and
//! 2 on a usage error (`USAGE_INVALID`); `--help` and `--version` print text, as clap writes them.
//! Slice 1 of issue #3697 has no server driver: nothing here starts Umbel yet.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use umbel_bench::pins::{DatasetPin, Pins, default_cache_dir, verify_file};
use umbel_bench::split::{self, SplitFile};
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
            let ids: Vec<&str> = units.iter().map(|(id, _)| id.as_str()).collect();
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
    }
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

/// Loads the dataset and returns its file's SHA-256 and each unit's id and stratum.
fn load_units(
    dataset: &DatasetPin,
    path: &Path,
) -> Result<(String, Vec<(String, String)>), BenchError> {
    let file = dataset.single_file()?;
    let (verified, units) = match dataset.id.as_str() {
        "longmemeval-s" => {
            let (verified, questions) = longmemeval::load(path, file)?;
            let units = questions
                .into_iter()
                .map(|question| (question.question_id, question.question_type))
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
