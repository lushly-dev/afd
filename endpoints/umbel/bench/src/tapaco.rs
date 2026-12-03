//! The loader for TaPaCo 1.0, English (`en.txt` from the authors' archive).
//!
//! Each line is one sentence: `paraphrase set id`, `sentence id`, `sentence`, `lists` and `tags`,
//! tab-separated. The sentences of a set are paraphrases of one another. Each set gives one pair:
//! side A is the sentence with the smallest sentence id, captured, and side B the next, matched.
//! A pair's id is its set id, which is also the split unit.
//!
//! Sets that share a sentence ([`sentence_digest`]) form one split group, so a sentence never
//! lies on both sides of the split.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::BenchError;
use crate::pairs::{Kind, Pair, sentence_digest};

/// One paraphrase set: its id and its sentences, in ascending sentence id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Set {
    /// The set's id.
    pub id: String,
    /// The sentences, each `(sentence id, text)`, in ascending sentence id.
    pub sentences: Vec<(u64, String)>,
}

impl Set {
    /// The set's pair: its first sentence as side A and its second as side B.
    pub fn pair(&self) -> Pair {
        Pair {
            id: self.id.clone(),
            a: self.sentences[0].1.clone(),
            b: self.sentences[1].1.clone(),
            kind: Kind::Paraphrase,
        }
    }
}

/// Parses `en.txt`'s bytes into its sets, in ascending set id.
///
/// It refuses a file that is not the layout: a line without five fields, an id that is not a
/// positive integer, a sentence id that repeats, an empty sentence, or a set of fewer than two.
pub fn parse(bytes: &[u8]) -> Result<Vec<Set>, BenchError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|error| shape(format!("the file is not UTF-8: {error}")))?;
    let Some(body) = text.strip_suffix('\n') else {
        return Err(shape("the last line has no newline".to_owned()));
    };
    let mut sets: BTreeMap<u64, Vec<(u64, String)>> = BTreeMap::new();
    let mut sentence_ids = HashSet::new();
    for (index, line) in body.split('\n').enumerate() {
        let at = index + 1;
        let fields: Vec<&str> = line.split('\t').collect();
        let [set, sentence, text, _lists, _tags] = fields.as_slice() else {
            return Err(shape(format!(
                "line {at} has {} fields, not 5",
                fields.len()
            )));
        };
        let positive = |field: &str| field.parse::<u64>().ok().filter(|n| *n > 0);
        let (Some(set), Some(sentence)) = (positive(set), positive(sentence)) else {
            return Err(shape(format!(
                "line {at}: the set id or sentence id is not a positive integer"
            )));
        };
        if !sentence_ids.insert(sentence) {
            return Err(shape(format!("line {at}: sentence id {sentence} repeats")));
        }
        if text.trim().is_empty() {
            return Err(shape(format!("line {at}: the sentence is empty")));
        }
        sets.entry(set)
            .or_default()
            .push((sentence, (*text).to_owned()));
    }
    let mut out = Vec::with_capacity(sets.len());
    for (id, mut sentences) in sets {
        if sentences.len() < 2 {
            return Err(shape(format!("set {id} holds one sentence")));
        }
        sentences.sort_by_key(|(sentence, _)| *sentence);
        out.push(Set {
            id: id.to_string(),
            sentences,
        });
    }
    Ok(out)
}

/// Each set's split group: the smallest set id, as a number, among the sets it shares a sentence
/// with, directly or through others, so that sets sharing a sentence land on one side. The
/// groups do not depend on the order of `sets`.
pub fn groups(sets: &[Set]) -> HashMap<String, String> {
    // Union-find over set positions, joined through every sentence digest.
    let mut parent: Vec<usize> = (0..sets.len()).collect();
    fn root(parent: &mut [usize], mut node: usize) -> usize {
        while parent[node] != node {
            parent[node] = parent[parent[node]];
            node = parent[node];
        }
        node
    }
    let mut first: HashMap<[u8; 32], usize> = HashMap::new();
    for (position, set) in sets.iter().enumerate() {
        for (_, text) in &set.sentences {
            let other = *first.entry(sentence_digest(text)).or_insert(position);
            let (a, b) = (root(&mut parent, position), root(&mut parent, other));
            if a != b {
                parent[a.max(b)] = a.min(b);
            }
        }
    }
    // Each root's name: the smallest id among its sets, compared as numbers, so that the groups
    // do not depend on the order `sets` is given in.
    let key = |set: &Set| (set.id.parse::<u64>().unwrap_or(u64::MAX), set.id.clone());
    let mut name: HashMap<usize, usize> = HashMap::new();
    for position in 0..sets.len() {
        let top = root(&mut parent, position);
        let smallest = name.entry(top).or_insert(position);
        if key(&sets[position]) < key(&sets[*smallest]) {
            *smallest = position;
        }
    }
    (0..sets.len())
        .map(|position| {
            let top = root(&mut parent, position);
            (sets[position].id.clone(), sets[name[&top]].id.clone())
        })
        .collect()
}

fn shape(message: String) -> BenchError {
    BenchError::new(
        "DATASET_INVALID",
        format!("TaPaCo: {message}"),
        "Extract en.txt from the pinned archive with the README's line",
    )
}
