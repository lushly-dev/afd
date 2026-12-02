//! A retrieval benchmark for Umbel on public data (issue #3697).
//!
//! This crate holds what every run rests on, and slice 1 of the issue builds only that:
//!
//! - [`pins`]: the public datasets in `datasets.toml`, each pinned by size and SHA-256, and the
//!   checks that refuse a file whose digest differs from its pin or that lies inside a git
//!   checkout.
//! - [`longmemeval`]: the loader for LongMemEval's `longmemeval_s`.
//! - [`split`]: the dev and held-out split, cut once by hash and committed under `splits/`.
//!
//! The benchmark is a client of Umbel's served commands. It links no `umbel` crate, and a test
//! reads `cargo metadata` to hold that. The driver that starts a server comes in a later slice.

pub mod error;
pub mod longmemeval;
pub mod pins;
pub mod split;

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
