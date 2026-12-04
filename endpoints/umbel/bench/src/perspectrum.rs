//! The loader for Perspectrum 1.0 (`perspectrum_with_answers_v1.0.json` and
//! `perspective_pool_v1.0.json`).
//!
//! A claim is a debatable statement, labelled with clusters of the perspectives that bear on it,
//! for and against. A perspective is a short statement of a view in the pool, named by its id. The
//! benchmark asks the claim and counts any of its labelled perspectives as a hit, so the clusters
//! and the stances are read together. A text's surrounding whitespace is dropped.
//!
//! Claims that share a text ([`crate::pairs::sentence_digest`]), their own or a perspective's,
//! form one split group, so none lies on both sides of the split.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::Deserialize;

use crate::BenchError;
use crate::pairs::groups_by_sentence;

/// One claim: the split unit, and the question asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claim {
    /// The claim's id.
    pub id: String,
    /// Its text.
    pub text: String,
    /// The ids of every perspective it is labelled with, for or against, in ascending order.
    pub perspectives: Vec<u64>,
}

/// The claims, in ascending id, and the pool's texts by perspective id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Perspectrum {
    /// The claims.
    pub claims: Vec<Claim>,
    /// The pool.
    pub pool: BTreeMap<u64, String>,
}

#[derive(Deserialize)]
struct RawClaim {
    #[serde(rename = "cId")]
    id: u64,
    text: String,
    perspectives: Vec<RawCluster>,
}

#[derive(Deserialize)]
struct RawCluster {
    pids: Vec<u64>,
}

#[derive(Deserialize)]
struct RawPerspective {
    #[serde(rename = "pId")]
    id: u64,
    text: String,
}

/// Parses the two files' bytes.
///
/// It refuses files that are not the layout: an id that repeats, an empty text, a claim with no
/// perspective, or one labelled with a perspective the pool does not hold.
pub fn parse(claims: &[u8], pool: &[u8]) -> Result<Perspectrum, BenchError> {
    // serde's message can quote the text it read, so only where it stopped is given.
    let layout = |file: &str, error: &serde_json::Error| {
        shape(format!(
            "the {file} file is not the layout at line {}, column {}",
            error.line(),
            error.column()
        ))
    };
    let raw_pool: Vec<RawPerspective> =
        serde_json::from_slice(pool).map_err(|error| layout("pool", &error))?;
    let raw_claims: Vec<RawClaim> =
        serde_json::from_slice(claims).map_err(|error| layout("claims", &error))?;
    let mut texts = BTreeMap::new();
    for perspective in raw_pool {
        let text = perspective.text.trim();
        if text.is_empty() {
            return Err(shape(format!("perspective {} is empty", perspective.id)));
        }
        if texts.insert(perspective.id, text.to_owned()).is_some() {
            return Err(shape(format!("perspective id {} repeats", perspective.id)));
        }
    }
    let mut by_id = BTreeMap::new();
    for claim in raw_claims {
        let text = claim.text.trim();
        if text.is_empty() {
            return Err(shape(format!("claim {} is empty", claim.id)));
        }
        let labelled: BTreeSet<u64> = claim
            .perspectives
            .iter()
            .flat_map(|cluster| cluster.pids.iter().copied())
            .collect();
        if labelled.is_empty() {
            return Err(shape(format!("claim {} has no perspective", claim.id)));
        }
        if let Some(id) = labelled.iter().find(|id| !texts.contains_key(id)) {
            return Err(shape(format!(
                "claim {} names perspective {id}, which the pool does not hold",
                claim.id
            )));
        }
        let parsed = Claim {
            id: claim.id.to_string(),
            text: text.to_owned(),
            perspectives: labelled.into_iter().collect(),
        };
        if by_id.insert(claim.id, parsed).is_some() {
            return Err(shape(format!("claim id {} repeats", claim.id)));
        }
    }
    Ok(Perspectrum {
        claims: by_id.into_values().collect(),
        pool: texts,
    })
}

impl Perspectrum {
    /// Every text of `claim`: its own, then its perspectives'.
    pub fn texts<'a>(&'a self, claim: &'a Claim) -> impl Iterator<Item = &'a str> {
        std::iter::once(claim.text.as_str()).chain(
            claim
                .perspectives
                .iter()
                .filter_map(|id| self.pool.get(id).map(String::as_str)),
        )
    }

    /// Each claim's split group: the smallest claim id, as a number, among the claims it shares a
    /// text with, directly or through others.
    pub fn groups(&self) -> HashMap<String, String> {
        let units: Vec<(&str, Vec<&str>)> = self
            .claims
            .iter()
            .map(|claim| (claim.id.as_str(), self.texts(claim).collect()))
            .collect();
        groups_by_sentence(&units)
    }

    /// The claims whose ids are `chosen`, in ascending id.
    pub fn side(&self, chosen: &HashSet<&str>) -> Vec<&Claim> {
        self.claims
            .iter()
            .filter(|claim| chosen.contains(claim.id.as_str()))
            .collect()
    }
}

fn shape(message: String) -> BenchError {
    BenchError::new(
        "DATASET_INVALID",
        format!("Perspectrum: {message}"),
        "Download the pinned files again with the README's lines",
    )
}
