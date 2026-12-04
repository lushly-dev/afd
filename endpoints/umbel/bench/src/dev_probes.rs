//! The probes of the benchmark's own gate: captured pairs through [`crate::probes`], and the rule
//! that they come from dev pairs alone.

use std::collections::{BTreeMap, HashSet};

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::BenchError;
use crate::pairs::{Kind, Pair, sentence_digest};
use crate::probes::{Converted, LabelledPair, Target, probes_file};
use crate::split::SplitFile;

/// The most probes the benchmark's own gate takes from a dev side. `store-records-eval` matches each
/// probe twice against the whole kind, so its time grows with the probes and with the store: 2,000
/// probes against 2,000 ideas took 8 minutes with `potion-base-8m`, and 5,000 against 8,000 ran past
/// 100 minutes unfinished with `potion-base-32m`.
pub const GATE_PROBES: usize = 1_000;

/// The wording id of an idea as it was captured (Ideas plugin specification, section 4.1).
pub fn first_wording(idea: &str) -> String {
    format!("{idea}.1")
}

/// The probes file for captured pairs, each with the idea its side A became: side B of each
/// paraphrase, whose duplicate is that idea's first wording. Refuses any pair that is not on
/// `split`'s dev side, whatever its kind, so no probes file is ever made from a held-out id.
///
/// A distinct pair gives no probe, since its partner is no duplicate. Neither does a pair whose
/// sides are the same letters and digits, since the host answers it as identical and the gate
/// counts only the nearest. Above [`GATE_PROBES`], the probes are the pairs with the smallest
/// `sha256("umbel-bench:probes:" + id)`. Each is matched as `reader`, since the space `init` makes names
/// no person for a probe without one.
pub fn dev_probes(
    split: &SplitFile,
    captured: &[(&Pair, &str)],
    target: &Target,
    reader: &str,
) -> Result<Converted, BenchError> {
    let dev: HashSet<&str> = split.dev.iter().map(String::as_str).collect();
    if let Some((pair, _)) = captured
        .iter()
        .find(|(pair, _)| !dev.contains(pair.id.as_str()))
    {
        return Err(BenchError::new(
            "PROBES_NOT_DEV",
            format!(
                "pair `{}` is not on the dev side of {} v{}, and probes are made from dev alone",
                pair.id, split.dataset, split.version
            ),
            "Measure the gate on dev, and give held-out the report of that run",
        ));
    }
    let mut chosen: Vec<&(&Pair, &str)> = captured
        .iter()
        .filter(|(pair, _)| {
            pair.kind == Kind::Paraphrase && sentence_digest(&pair.a) != sentence_digest(&pair.b)
        })
        .collect();
    if chosen.is_empty() {
        return Err(BenchError::new(
            "PROBES_NONE",
            "the captured pairs hold no paraphrase to make a probe from",
            "Run the whole dev side, or pass a larger --max-pairs",
        ));
    }
    if chosen.len() > GATE_PROBES {
        chosen.sort_by_cached_key(|(pair, _)| -> [u8; 32] {
            Sha256::digest(format!("umbel-bench:probes:{}", pair.id)).into()
        });
        chosen.truncate(GATE_PROBES);
    }
    // Side B is never stored, so only side A is in the map, and no probe has a record of its own.
    let side_a = |pair: &Pair| format!("{}:a", pair.id);
    let records: BTreeMap<String, String> = chosen
        .iter()
        .map(|(pair, idea)| (side_a(pair), first_wording(idea)))
        .collect();
    let pairs: Vec<LabelledPair> = chosen
        .iter()
        .map(|(pair, _)| LabelledPair {
            probe: pair.id.clone(),
            text: pair.b.clone(),
            candidate: side_a(pair),
            same: true,
        })
        .collect();
    let mut converted = probes_file(&pairs, &records, target)?;
    for probe in converted.file["probes"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        probe["reader"] = json!(reader);
    }
    Ok(converted)
}
