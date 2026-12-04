//! The embedding models in `models.toml`, checked against their pins as a dataset is, and the
//! configuration that has a throwaway workspace load one.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::BenchError;
use crate::pins::{FilePin, dataset_digest, default_cache_dir, verify_file};

/// The pins this build carries: `models.toml` beside the crate's manifest.
pub const MODELS_TOML: &str = include_str!("../models.toml");

/// Every pinned model.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPins {
    /// The file's format version, 1.
    pub version: u32,
    /// The models, in the order the file lists them.
    #[serde(rename = "model")]
    pub models: Vec<ModelPin>,
}

/// One public embedding model.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPin {
    /// The id `--model` takes, which is also its `[models]` id in the throwaway workspace.
    pub id: String,
    /// A readable name.
    pub title: String,
    /// The authors' page.
    pub homepage: String,
    /// The licence the authors give.
    pub licence: String,
    /// Where that licence is stated.
    pub licence_source: String,
    /// The host's provider for it. `static` is the only one the benchmark runs.
    pub provider: String,
    /// The files the provider reads, each pinned.
    #[serde(rename = "file")]
    pub files: Vec<FilePin>,
}

impl ModelPins {
    /// The pins in `models.toml`.
    pub fn builtin() -> Result<Self, BenchError> {
        let invalid = |message: String| {
            BenchError::new(
                "PINS_INVALID",
                format!("models.toml: {message}"),
                "Fix models.toml",
            )
        };
        let pins: Self = toml::from_str(MODELS_TOML).map_err(|error| invalid(error.to_string()))?;
        if pins.version != 1 {
            return Err(invalid(format!("version {} is not 1", pins.version)));
        }
        if let Some(other) = pins.models.iter().find(|model| model.provider != "static") {
            return Err(invalid(format!(
                "`{}` names provider `{}`, and the benchmark runs `static` alone",
                other.id, other.provider
            )));
        }
        Ok(pins)
    }

    /// The model with `id`.
    pub fn model(&self, id: &str) -> Result<&ModelPin, BenchError> {
        self.models
            .iter()
            .find(|model| model.id == id)
            .ok_or_else(|| {
                let known: Vec<&str> = self.models.iter().map(|model| model.id.as_str()).collect();
                BenchError::new(
                    "MODEL_UNKNOWN",
                    format!("no model `{id}` is pinned in models.toml"),
                    format!("Use one of: {}", known.join(", ")),
                )
            })
    }
}

/// A model whose files were checked against their pins.
#[derive(Debug, Clone)]
pub struct CheckedModel {
    /// Its pin.
    pub pin: ModelPin,
    /// Each file's checked path, in the pin's order.
    paths: Vec<PathBuf>,
}

impl ModelPin {
    /// Where the model's files are looked for: `<cache>/umbel-bench/models/<id>/`.
    pub fn default_dir(&self) -> Option<PathBuf> {
        default_cache_dir("models").map(|dir| dir.join(&self.id))
    }

    /// The model's digest: its files' names and SHA-256, as a dataset of several files is named.
    pub fn digest(&self) -> String {
        dataset_digest(
            self.files
                .iter()
                .map(|file| (file.name.as_str(), file.sha256.as_str())),
        )
    }

    /// Checks every file of the model in `dir` against its pin.
    pub fn check(&self, dir: &Path) -> Result<CheckedModel, BenchError> {
        let paths = self
            .files
            .iter()
            .map(|file| {
                verify_file(&dir.join(&file.name), file)
                    .map(|verified| verified.path)
                    .map_err(|error| {
                        BenchError::new(
                            "MODEL_FILE_REFUSED",
                            format!("model `{}`: {}", self.id, error.message),
                            format!(
                                "Download {} to {} with the README's line for it",
                                file.url,
                                dir.display()
                            ),
                        )
                    })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(CheckedModel {
            pin: self.clone(),
            paths,
        })
    }
}

impl CheckedModel {
    /// The model's directory in a workspace, relative to its root.
    fn workspace_dir(&self) -> String {
        format!("models/{}", self.pin.id)
    }

    /// Copies the model's files into `workspace`, where the host reads and checks them.
    pub fn install(&self, workspace: &Path) -> std::io::Result<()> {
        let dir = workspace.join(self.workspace_dir());
        std::fs::create_dir_all(&dir)?;
        for (file, path) in self.pin.files.iter().zip(&self.paths) {
            std::fs::copy(path, dir.join(&file.name))?;
        }
        Ok(())
    }
}

impl ModelPin {
    /// `config` with the model declared and the space `main` configured for meaning with it, at
    /// the host's default weight and k.
    pub fn configure(&self, config: &str) -> Result<String, BenchError> {
        let unexpected = |message: String| {
            BenchError::new(
                "WORKSPACE_UNEXPECTED",
                format!("the new workspace's umbel.toml {message}"),
                "Check that --umbel names a built umbel-first-party",
            )
        };
        let mut table: toml::Table = toml::from_str(config)
            .map_err(|error| unexpected(format!("could not be read: {error}")))?;
        if table.contains_key("models") {
            return Err(unexpected("already configures models".to_owned()));
        }
        let files: toml::Table = self
            .files
            .iter()
            .map(|file| {
                (
                    file.name.clone(),
                    toml::Value::String(format!("sha256:{}", file.sha256)),
                )
            })
            .collect();
        let model = toml::Table::from_iter([
            ("provider".to_owned(), self.provider.clone().into()),
            ("name".to_owned(), self.id.clone().into()),
            ("dir".to_owned(), format!("models/{}", self.id).into()),
            ("files".to_owned(), files.into()),
        ]);
        table.insert(
            "models".to_owned(),
            toml::Table::from_iter([(self.id.clone(), model.into())]).into(),
        );
        let meaning = toml::Table::from_iter([("model".to_owned(), self.id.clone().into())]);
        let mut at = &mut table;
        for key in ["spaces", "main"] {
            at = at
                .entry(key)
                .or_insert_with(|| toml::Table::new().into())
                .as_table_mut()
                .ok_or_else(|| unexpected(format!("holds `{key}` as something but a table")))?;
        }
        at.insert("meaning".to_owned(), meaning.into());
        toml::to_string(&table).map_err(|error| unexpected(error.to_string()))
    }
}
