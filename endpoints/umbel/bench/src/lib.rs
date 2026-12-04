//! A retrieval benchmark for Umbel on public data (issue #3697).
//!
//! - [`pins`]: the public datasets in `datasets.toml`, each pinned by size and SHA-256, and the
//!   checks that refuse a file whose digest differs from its pin or that lies inside a git
//!   checkout.
//! - [`longmemeval`], [`paws`], [`tapaco`] and [`perspectrum`]: the loaders for LongMemEval's
//!   `longmemeval_s`, PAWS-Wiki, TaPaCo English and Perspectrum, and [`dataset`], which loads any
//!   pinned dataset.
//! - [`split`]: the dev and held-out split, cut once (by hash, or by the authors' files) and
//!   committed under `splits/`.
//! - [`pairs`], [`ideas`] and [`ideas_run`]: how sentence pairs become `ideas-capture` and
//!   `ideas-match` calls, one workspace per split side, and their report.
//! - [`ask_run`]: how Perspectrum's claims become `ideas-ask` calls, and their report.
//! - [`models`], [`dev_probes`] and [`gate`]: the pinned embedding models `fused` is measured with,
//!   the probes made from dev pairs alone, and the gate that decides whether `fused` is served.
//! - [`mapping`]: how a question becomes `memory-capture` and `memory-recall` calls, and how hits
//!   become ranked sessions.
//! - [`probes`]: labelled pairs to a `store-records-eval` probes file, for [`dev_probes`] and for a
//!   deployer's run over their own pairs (issue #3698).
//! - [`driver`]: a throwaway Umbel instance per question, reached over MCP stdio.
//! - [`score`]: recall at 1, 5 and 10, and what the host did to the text.
//! - [`run`] and [`heldout`]: the `run` command's checks, its report and the held-out record.
//!
//! The benchmark is a client of Umbel's served commands. It links no `umbel` crate, and a test
//! reads `cargo metadata` to hold that.

pub mod ask_run;
pub mod dataset;
pub mod dev_probes;
pub mod driver;
pub mod error;
pub mod gate;
pub mod heldout;
pub mod ideas;
pub mod ideas_run;
pub mod longmemeval;
pub mod mapping;
pub mod models;
pub mod pairs;
pub mod paws;
pub mod perspectrum;
pub mod pins;
pub mod probes;
pub mod run;
pub mod score;
pub mod split;
pub mod tapaco;

pub use error::BenchError;

/// Lowercase hexadecimal of `bytes`.
pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    out
}
