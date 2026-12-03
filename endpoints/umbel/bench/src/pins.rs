//! The dataset pins in `datasets.toml`, and the checks a dataset file passes before it is read.
//!
//! A file is read only when it lies outside every git checkout and its SHA-256 equals its pin.
//! The first refusal keeps a dataset from being staged into this repository by accident; the
//! second keeps every figure tied to the exact bytes its split was cut from.

use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::BenchError;

/// The pins this build carries: `datasets.toml` beside the crate's manifest.
pub const DATASETS_TOML: &str = include_str!("../datasets.toml");

/// Every pinned dataset.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pins {
    /// The file's format version, 1.
    pub version: u32,
    /// The datasets, in the order the file lists them.
    #[serde(rename = "dataset")]
    pub datasets: Vec<DatasetPin>,
}

/// One public dataset.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatasetPin {
    /// The id the benchmark and its splits use, such as `longmemeval-s`.
    pub id: String,
    /// A readable name.
    pub title: String,
    /// The authors' page.
    pub homepage: String,
    /// The licence the authors give.
    pub licence: String,
    /// Where that licence is stated.
    pub licence_source: String,
    /// What one unit of the split is, such as `question`.
    pub unit: String,
    /// How many units the pinned files hold.
    pub units: usize,
    /// The files, each pinned.
    #[serde(rename = "file")]
    pub files: Vec<FilePin>,
}

/// One file of a dataset, pinned by size and SHA-256.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FilePin {
    /// The file's name, as downloaded.
    pub name: String,
    /// Where to download it, at a fixed revision.
    pub url: String,
    /// Its size in bytes.
    pub size: u64,
    /// Its SHA-256, 64 lowercase hexadecimal digits.
    pub sha256: String,
    /// The file this one is made from, when the authors publish it in another form: an archive
    /// to extract it from, or a Parquet file to convert. `url` is then the source's URL.
    #[serde(default)]
    pub from: Option<SourcePin>,
}

/// The published file a pinned file is made from, by the README's line for it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourcePin {
    /// The published file's name.
    pub name: String,
    /// Its size in bytes.
    pub size: u64,
    /// Its SHA-256, 64 lowercase hexadecimal digits.
    pub sha256: String,
    /// How the pinned file is made from it, in words; the README gives the command.
    pub how: String,
}

impl FilePin {
    /// What to do when the file is missing or its bytes are not the pinned ones.
    pub fn fetch_hint(&self) -> String {
        match &self.from {
            None => format!("Download it again from {}, the pinned revision", self.url),
            Some(from) => format!(
                "Download {} again from {} and make {} from it with the README's line ({})",
                from.name, self.url, self.name, from.how
            ),
        }
    }
}

/// A dataset file that passed both checks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedFile {
    /// The file's canonical path.
    pub path: PathBuf,
    /// Its SHA-256, equal to its pin's.
    pub sha256: String,
    /// Its size in bytes.
    pub size: u64,
}

impl Pins {
    /// The pins this build carries, from [`DATASETS_TOML`].
    pub fn builtin() -> Result<Self, BenchError> {
        Self::parse(DATASETS_TOML)
    }

    /// Parses and checks a `datasets.toml`.
    pub fn parse(text: &str) -> Result<Self, BenchError> {
        let pins: Self = toml::from_str(text).map_err(|error| {
            BenchError::new(
                "PINS_INVALID",
                format!("datasets.toml could not be read: {error}"),
                "Fix datasets.toml so it matches the shape its comments describe",
            )
        })?;
        if pins.version != 1 {
            return Err(BenchError::new(
                "PINS_INVALID",
                format!(
                    "datasets.toml has version {}, and this build reads version 1",
                    pins.version
                ),
                "Use the umbel-bench built from the same commit as datasets.toml",
            ));
        }
        let mut ids = Vec::new();
        for dataset in &pins.datasets {
            if ids.contains(&dataset.id.as_str()) {
                return Err(invalid(format!("dataset `{}` is listed twice", dataset.id)));
            }
            ids.push(&dataset.id);
            if dataset.files.is_empty() {
                return Err(invalid(format!("dataset `{}` pins no file", dataset.id)));
            }
            for file in &dataset.files {
                let source_ok = file
                    .from
                    .as_ref()
                    .is_none_or(|from| is_sha256_hex(&from.sha256));
                if !is_sha256_hex(&file.sha256) || !source_ok {
                    return Err(invalid(format!(
                        "file `{}` of `{}` has a sha256 that is not 64 lowercase hex digits",
                        file.name, dataset.id
                    )));
                }
            }
        }
        Ok(pins)
    }

    /// The dataset with `id`.
    pub fn dataset(&self, id: &str) -> Result<&DatasetPin, BenchError> {
        self.datasets
            .iter()
            .find(|dataset| dataset.id == id)
            .ok_or_else(|| {
                let known: Vec<&str> = self
                    .datasets
                    .iter()
                    .map(|dataset| dataset.id.as_str())
                    .collect();
                BenchError::new(
                    "DATASET_UNKNOWN",
                    format!("no dataset `{id}` is pinned"),
                    format!("Use one of: {}", known.join(", ")),
                )
            })
    }
}

impl DatasetPin {
    /// The digest the dataset's splits and reports name: a one-file dataset's SHA-256, or, for
    /// several files, the SHA-256 of their `sha256sum` lines (`<sha256>  <name>` and a newline
    /// each) in the order `datasets.toml` lists them.
    pub fn digest(&self) -> String {
        dataset_digest(
            self.files
                .iter()
                .map(|file| (file.name.as_str(), file.sha256.as_str())),
        )
    }

    /// The dataset's only file.
    pub fn single_file(&self) -> Result<&FilePin, BenchError> {
        match self.files.as_slice() {
            [file] => Ok(file),
            _ => Err(invalid(format!(
                "dataset `{}` pins {} files, and its loader reads one",
                self.id,
                self.files.len()
            ))),
        }
    }
}

/// The digest of a dataset made of `files`, each `(name, sha256)`: a lone file's SHA-256, or the
/// SHA-256 of their `sha256sum` lines in order.
pub fn dataset_digest<'a>(files: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let files: Vec<(&str, &str)> = files.into_iter().collect();
    match files.as_slice() {
        [(_, sha256)] => (*sha256).to_owned(),
        _ => {
            let mut hasher = Sha256::new();
            for (name, sha256) in files {
                hasher.update(format!("{sha256}  {name}\n").as_bytes());
            }
            crate::hex(&hasher.finalize())
        }
    }
}

fn invalid(message: String) -> BenchError {
    BenchError::new("PINS_INVALID", message, "Fix datasets.toml")
}

fn is_sha256_hex(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// The cache directory for `dataset`: `$XDG_CACHE_HOME/umbel-bench/<dataset>/`, or
/// `$HOME/.cache/umbel-bench/<dataset>/` when `XDG_CACHE_HOME` is unset or relative (as the XDG
/// base directory specification says). `None` when neither gives an absolute directory.
pub fn cache_dir(
    dataset: &str,
    xdg_cache_home: Option<OsString>,
    home: Option<OsString>,
) -> Option<PathBuf> {
    let xdg = xdg_cache_home
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let root = xdg.or_else(|| {
        home.map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .map(|home| home.join(".cache"))
    })?;
    Some(root.join("umbel-bench").join(dataset))
}

/// [`cache_dir`] from this process's environment.
pub fn default_cache_dir(dataset: &str) -> Option<PathBuf> {
    cache_dir(
        dataset,
        std::env::var_os("XDG_CACHE_HOME"),
        std::env::var_os("HOME"),
    )
}

/// Refuses a path inside a git checkout, this one or any other, and returns its canonical path.
///
/// A directory is a checkout when it holds a `.git` entry, a directory in a main checkout and a
/// file in a linked worktree. The ancestors of both the path as named ([`as_named`]) and its
/// canonical path are checked, so a symbolic link, to a file or a folder, is refused in either
/// direction: one from outside that points into a checkout, and one inside a checkout, which would
/// commit the path it names. A `..` is resolved as the system resolves it, never walked through.
pub fn refuse_inside_git_checkout(path: &Path) -> Result<PathBuf, BenchError> {
    let canonical = path.canonicalize().map_err(|error| {
        BenchError::new(
            "DATASET_NOT_FOUND",
            format!("{} could not be opened: {error}", path.display()),
            "Download the file with the README's line for it, or pass its path with --data",
        )
    })?;
    let given = as_named(path).unwrap_or_else(|| canonical.clone());
    let checkout = [&given, &canonical].into_iter().find_map(|path| {
        path.ancestors()
            .skip(1)
            .find(|dir| dir.join(".git").exists())
    });
    if let Some(checkout) = checkout {
        return Err(BenchError::new(
            "DATASET_INSIDE_CHECKOUT",
            format!(
                "{} is inside the git checkout at {}, where it could be committed",
                path.display(),
                checkout.display()
            ),
            format!(
                "Keep dataset files outside every git checkout: download it to a directory outside \
                 {} (by default $XDG_CACHE_HOME/umbel-bench/<dataset>/) and pass its path with --data",
                checkout.display()
            ),
        ));
    }
    Ok(canonical)
}

/// `path` made absolute with each `..` resolved as the system resolves it (after the links before
/// it), and every other link kept as named. `None` when the path cannot be made absolute.
fn as_named(path: &Path) -> Option<PathBuf> {
    let absolute = std::path::absolute(path).ok()?;
    let mut named = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                let real = named.canonicalize().unwrap_or_else(|_| named.clone());
                named = real.parent().map_or(real.clone(), Path::to_path_buf);
            }
            other => named.push(other),
        }
    }
    Some(named)
}

/// The SHA-256 of the file at `path`, as lowercase hex, and its size in bytes.
pub fn sha256_file(path: &Path) -> io::Result<(String, u64)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 1 << 20];
    let mut size = 0_u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        size += read as u64;
    }
    Ok((crate::hex(&hasher.finalize()), size))
}

/// Checks the file at `path` against `pin`: refused inside a git checkout, refused when its size
/// or its SHA-256 differs from the pin's. It streams the file and keeps none of it.
pub fn verify_file(path: &Path, pin: &FilePin) -> Result<VerifiedFile, BenchError> {
    let canonical = refuse_inside_git_checkout(path)?;
    check_size(&canonical, pin)?;
    let (sha256, size) = sha256_file(&canonical).map_err(|error| unreadable(&canonical, &error))?;
    check_digest(canonical, sha256, size, pin)
}

/// [`verify_file`], returning the file's bytes too, read once, for a loader to parse. The size is
/// checked before the file is read, so a file of another size is never held in memory.
pub fn read_verified(path: &Path, pin: &FilePin) -> Result<(VerifiedFile, Vec<u8>), BenchError> {
    let canonical = refuse_inside_git_checkout(path)?;
    check_size(&canonical, pin)?;
    let bytes = std::fs::read(&canonical).map_err(|error| unreadable(&canonical, &error))?;
    let sha256 = crate::hex(&Sha256::digest(&bytes));
    let verified = check_digest(canonical, sha256, bytes.len() as u64, pin)?;
    Ok((verified, bytes))
}

fn unreadable(path: &Path, error: &io::Error) -> BenchError {
    BenchError::new(
        "DATASET_UNREADABLE",
        format!("{} could not be read: {error}", path.display()),
        "Check the file's permissions, or download it again",
    )
}

fn check_size(path: &Path, pin: &FilePin) -> Result<(), BenchError> {
    let size = std::fs::metadata(path)
        .map_err(|error| unreadable(path, &error))?
        .len();
    if size != pin.size {
        return Err(BenchError::new(
            "DATASET_SIZE_MISMATCH",
            format!(
                "{} has {size} bytes; `{}` is pinned at {} bytes",
                path.display(),
                pin.name,
                pin.size
            ),
            format!(
                "{}; if its SHA-256 is the pinned one, correct `size` in datasets.toml",
                pin.fetch_hint()
            ),
        ));
    }
    Ok(())
}

fn check_digest(
    path: PathBuf,
    sha256: String,
    size: u64,
    pin: &FilePin,
) -> Result<VerifiedFile, BenchError> {
    if sha256 != pin.sha256 || size != pin.size {
        return Err(BenchError::new(
            "DATASET_DIGEST_MISMATCH",
            format!(
                "{} has SHA-256 {sha256} and {size} bytes; `{}` is pinned at {} and {} bytes",
                path.display(),
                pin.name,
                pin.sha256,
                pin.size
            ),
            pin.fetch_hint(),
        ));
    }
    Ok(VerifiedFile { path, sha256, size })
}
