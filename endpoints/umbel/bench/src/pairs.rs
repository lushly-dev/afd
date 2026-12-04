//! Sentence pairs for `ideas-match`: one side captured, the other matched.
//!
//! A [`Pair`] is side A, which is captured as an idea, and side B, which is matched against every
//! captured idea of its split. A paraphrase pair scores a hit at k when A's idea is among B's
//! first k candidates. A distinct pair (PAWS label 0) is counted where A's idea appears and in
//! which band, so false nearness is measured on the bands that are actually served.

use std::collections::HashMap;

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

/// Each unit's split group, from `units` as `(id, sentences)`: the smallest id, as a number, among
/// the units it shares a sentence with ([`sentence_digest`]), directly or through others, so that
/// units sharing a sentence land on one side. The groups do not depend on the order of `units`.
pub fn groups_by_sentence(units: &[(&str, Vec<&str>)]) -> HashMap<String, String> {
    // Union-find over unit positions, joined through every sentence digest.
    let mut parent: Vec<usize> = (0..units.len()).collect();
    fn root(parent: &mut [usize], mut node: usize) -> usize {
        while parent[node] != node {
            parent[node] = parent[parent[node]];
            node = parent[node];
        }
        node
    }
    let mut first: HashMap<[u8; 32], usize> = HashMap::new();
    for (position, (_, sentences)) in units.iter().enumerate() {
        for text in sentences {
            let other = *first.entry(sentence_digest(text)).or_insert(position);
            let (a, b) = (root(&mut parent, position), root(&mut parent, other));
            if a != b {
                parent[a.max(b)] = a.min(b);
            }
        }
    }
    // Each root's name: the smallest id among its units, compared as numbers, so that the groups
    // do not depend on the order `units` is given in.
    let key = |position: usize| {
        let id = units[position].0;
        (id.parse::<u64>().unwrap_or(u64::MAX), id)
    };
    let mut name: HashMap<usize, usize> = HashMap::new();
    for position in 0..units.len() {
        let top = root(&mut parent, position);
        let smallest = name.entry(top).or_insert(position);
        if key(position) < key(*smallest) {
            *smallest = position;
        }
    }
    (0..units.len())
        .map(|position| {
            let top = root(&mut parent, position);
            (units[position].0.to_owned(), units[name[&top]].0.to_owned())
        })
        .collect()
}
