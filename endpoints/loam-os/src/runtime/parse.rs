//! Reading what the runtime's program prints: sizes, `stats`' usage and `system df`'s disk.

use super::{Disk, LABEL, Usage};

/// A size as the runtime prints it (`8.44GB`, `1.5GiB`, `0B`), in bytes. Docker's disk sizes are
/// decimal and its memory sizes binary; both are read. Docker prints a container's size with three
/// digits (`%.3g`), so one that rounds up to 1,000 of its unit has an exponent (`1e+03MB`).
pub fn parse_size(text: &str) -> Option<u64> {
    let text = text.trim();
    let mut split = text
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(text.len());
    if let Some(exponent) = text[split..].strip_prefix("e+") {
        split += "e+".len()
            + exponent
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(exponent.len());
    }
    let (number, unit) = text.split_at(split);
    let number: f64 = number.parse().ok()?;
    let scale: f64 = match unit.trim() {
        "" | "B" => 1.0,
        "kB" | "KB" | "k" => 1e3,
        "MB" | "M" => 1e6,
        "GB" | "G" => 1e9,
        "TB" | "T" => 1e12,
        "KiB" => 1024.0,
        "MiB" => 1024.0 * 1024.0,
        "GiB" => 1024.0 * 1024.0 * 1024.0,
        "TiB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let bytes = (number * scale).round() as u64;
    Some(bytes)
}

/// `stats`' `<used> / <limit>|<cpu>%`.
pub(super) fn parse_usage(out: &str) -> Option<Usage> {
    let line = out.lines().find(|line| !line.trim().is_empty())?;
    let (memory, cpu) = line.split_once('|')?;
    let used = memory.split('/').next()?;
    Some(Usage {
        memory_bytes: parse_size(used)?,
        cpu_percent: cpu.trim().trim_end_matches('%').trim().parse().ok()?,
    })
}

/// Whether a `Labels` field (`k=v,k=v`) carries [`LABEL`].
fn carries_label(labels: &str) -> bool {
    labels
        .split(',')
        .any(|pair| pair.split('=').next() == Some(LABEL))
}

/// `system df --verbose --format json`: the labelled volumes and containers' sizes.
pub(super) fn parse_disk(out: &str) -> Result<Disk, String> {
    let document: serde_json::Value = serde_json::from_str(out.trim())
        .map_err(|error| format!("not one JSON document ({error})"))?;
    let mut disk = Disk::default();
    let entries = |key: &str| {
        document[key]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .to_vec()
    };
    for (key, name_key) in [("Volumes", "Name"), ("Containers", "Names")] {
        for entry in entries(key) {
            if !entry["Labels"].as_str().is_some_and(carries_label) {
                continue;
            }
            let name = entry[name_key]
                .as_str()
                .ok_or_else(|| format!("a labelled entry of {key} has no {name_key}"))?;
            let size = entry["Size"]
                .as_str()
                .and_then(parse_size)
                .ok_or_else(|| format!("{key} `{name}` has no size the host can read"))?;
            let into = if key == "Volumes" {
                &mut disk.volumes
            } else {
                &mut disk.containers
            };
            into.insert(name.to_owned(), size);
        }
    }
    Ok(disk)
}
