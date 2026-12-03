//! Sentence pairs for `ideas-match`: one side captured, the other matched.
//!
//! A [`Pair`] is side A, which is captured as an idea, and side B, which is matched against every
//! captured idea of its split. A paraphrase pair scores a hit at k when A's idea is among B's
//! first k candidates. A distinct pair (PAWS label 0) is counted where A's idea appears and in
//! which band, so false nearness is measured on the bands that are actually served.

use sha2::{Digest, Sha256};

/// Whether a pair's sides say the same thing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    /// The two sides are paraphrases: PAWS label 1, and every TaPaCo pair.
    Paraphrase,
    /// The two sides say different things in nearly the same words: PAWS label 0.
    Distinct,
}

impl Kind {
    /// `paraphrase` or `distinct`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Paraphrase => "paraphrase",
            Self::Distinct => "distinct",
        }
    }
}

/// One pair of a dataset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pair {
    /// The pair's id, unique in the dataset: the split unit for PAWS, `<set>` for TaPaCo.
    pub id: String,
    /// The captured side.
    pub a: String,
    /// The matched side.
    pub b: String,
    /// Paraphrase or distinct.
    pub kind: Kind,
}

/// A sentence's digest for the leak check: the SHA-256 of its letters and digits, lowercased,
/// with everything else dropped. It is broader than the host's identical digest (which keeps
/// punctuation), so the check that no digest appears on both sides of a split is the stricter one.
pub fn sentence_digest(text: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 4];
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            hasher.update(c.encode_utf8(&mut buffer).as_bytes());
        }
    }
    hasher.finalize().into()
}
