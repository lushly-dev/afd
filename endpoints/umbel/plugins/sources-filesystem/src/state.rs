//! The sync state (specification section 5.2): for each file of a collection, what was seen the
//! last time it was read, so an unchanged file is recognised from its size and modification time
//! alone.
//!
//! One record holds at most 2 MiB, and a collection may hold 100 000 files, so the state is
//! sharded: 256 records of kind `sync-shard`, the shard chosen by the first byte of the path's
//! hash, each only written when one of its files changed. A record of kind `sync-state`, one per
//! collection, says when the collection was last synced and to which revision. Both carry the
//! access set `["space"]`: they hold paths, which a reader of the space who runs a sync sees
//! anyway.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError};
use umbel_store::{ContentHash, Envelope, Expect, Origin, Sensitivity};

/// The records' kinds.
const SHARD_KIND: &str = "sync-shard";
const STATE_KIND: &str = "sync-state";
/// How many shards a collection's state is split into.
const SHARDS: usize = 256;
/// One page of a collection's shards: all of them at once.
const SHARDS_PER_PAGE: u32 = 256;

/// What was seen of one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Entry {
    /// Size in bytes, from the listing.
    pub(crate) size: u64,
    /// Modification time in milliseconds, from the listing.
    pub(crate) mtime_ms: i64,
    /// `sha256:<hex>` of the bytes, when they were read.
    pub(crate) hash: Option<String>,
    /// The warning code the file was skipped with, when it was.
    pub(crate) skip: Option<String>,
    /// The access set and sensitivity of the stored document; `None` for a skipped file.
    pub(crate) stored: Option<(Vec<String>, Sensitivity)>,
    /// The inherited rule's key when the file was read (`access::INVALID_KEY` for a rule that
    /// did not read).
    pub(crate) inherit: String,
    /// The collection digest the file was read under.
    pub(crate) cfg: String,
}

/// The state of one collection.
#[derive(Debug, Default)]
pub(crate) struct State {
    files: BTreeMap<String, Entry>,
    dirty: BTreeSet<usize>,
}

#[cfg(test)]
thread_local! {
    static HASHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn shard_of(path: &str) -> usize {
    #[cfg(test)]
    HASHES.set(HASHES.get() + 1);
    let hash = ContentHash::of(path.as_bytes()).to_string();
    hash.strip_prefix("sha256:")
        .and_then(|hex| hex.get(..2))
        .and_then(|byte| usize::from_str_radix(byte, 16).ok())
        .unwrap_or(0)
        % SHARDS
}

fn shard_id(collection: &str, shard: usize) -> String {
    format!("{collection}/{shard:02x}")
}

fn bookkeeping(sensitivity: Sensitivity, now: &str) -> Envelope {
    Envelope {
        version: umbel_store::ENVELOPE_VERSION,
        origin: Origin::DocumentDerived,
        space: String::new(),
        plugin: None,
        agent: None,
        principal: None,
        session: None,
        trace_id: None,
        observed_at: now.to_owned(),
        valid_from: None,
        valid_until: None,
        confidence: None,
        authority: None,
        sources: None,
        generated: None,
        content_hash: None,
        derived_from: None,
        access: vec!["space".to_owned()],
        sensitivity: Some(sensitivity),
        redactions: None,
        constraints: None,
        confirmation: None,
        delegation_chain: None,
    }
}

fn sensitivity_name(sensitivity: Sensitivity) -> &'static str {
    match sensitivity {
        Sensitivity::Public => "public",
        Sensitivity::Internal => "internal",
        Sensitivity::Confidential => "confidential",
        Sensitivity::Restricted => "restricted",
    }
}

fn parse_sensitivity(name: &str) -> Option<Sensitivity> {
    serde_json::from_value(Value::String(name.to_owned())).ok()
}

/// A shard's body: `{ version, sets, files: { path: [size, mtime, hash, skip, set, inherit, cfg] } }`.
fn encode(files: Vec<(&String, &Entry)>) -> Value {
    let mut sets: Vec<(Vec<String>, Sensitivity)> = Vec::new();
    let mut body = serde_json::Map::new();
    for (path, entry) in files {
        let set = entry.stored.as_ref().map(|stored| {
            sets.iter()
                .position(|known| known == stored)
                .unwrap_or_else(|| {
                    sets.push(stored.clone());
                    sets.len() - 1
                })
        });
        body.insert(
            path.clone(),
            json!([
                entry.size,
                entry.mtime_ms,
                entry.hash,
                entry.skip,
                set,
                entry.inherit,
                entry.cfg
            ]),
        );
    }
    json!({
        "version": 1,
        "sets": sets
            .iter()
            .map(|(access, sensitivity)| json!([access, sensitivity_name(*sensitivity)]))
            .collect::<Vec<_>>(),
        "files": body,
    })
}

fn decode(body: &Value, into: &mut BTreeMap<String, Entry>) -> Option<()> {
    let sets: Vec<(Vec<String>, Sensitivity)> = body
        .get("sets")?
        .as_array()?
        .iter()
        .map(|set| {
            let pair = set.as_array()?;
            let access = pair
                .first()?
                .as_array()?
                .iter()
                .map(|token| token.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()?;
            Some((access, parse_sensitivity(pair.get(1)?.as_str()?)?))
        })
        .collect::<Option<Vec<_>>>()?;
    for (path, row) in body.get("files")?.as_object()? {
        let row = row.as_array()?;
        let text = |at: usize| row.get(at).and_then(Value::as_str).map(str::to_owned);
        into.insert(
            path.clone(),
            Entry {
                size: row.first()?.as_u64()?,
                mtime_ms: row.get(1)?.as_i64()?,
                hash: text(2),
                skip: text(3),
                stored: match row.get(4)? {
                    Value::Null => None,
                    index => Some(sets.get(usize::try_from(index.as_u64()?).ok()?)?.clone()),
                },
                inherit: text(5)?,
                cfg: text(6)?,
            },
        );
    }
    Some(())
}

impl State {
    /// Read every shard of `collection`. A shard that does not read is treated as empty, which
    /// makes the next sync read its files again.
    ///
    /// The shards are listed, not fetched one id at a time: a collection keeps only the shards
    /// its files hash to, and 256 lookups per collection made a small sync take seconds, past
    /// the call's deadline on a loaded machine (#4109). Both stores list a kind in byte order of
    /// id, so `collection`'s shards are the run that follows `"<collection>/"`. A page can still
    /// carry the next collection's shards, which are read and dropped, so a record of another
    /// collection that does not read can fail this load too.
    pub(crate) fn load(cx: &Cx, space: &str, collection: &str) -> Result<Self, HostError> {
        let prefix = format!("{collection}/");
        let mut files = BTreeMap::new();
        let mut after = prefix.clone();
        loop {
            let page = cx.record_list(space, SHARD_KIND, Some(&after), SHARDS_PER_PAGE)?;
            let mut past = false;
            for record in &page.items {
                let Some(shard) = record.id.strip_prefix(&prefix) else {
                    past = true;
                    break;
                };
                if shard.len() == 2
                    && shard
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
                {
                    let _ = decode(&record.body, &mut files);
                }
                // `ff` is the last shard id, so nothing after it is this collection's.
                if shard == "ff" {
                    past = true;
                    break;
                }
            }
            match page.next {
                Some(next) if !past => after = next,
                _ => break,
            }
        }
        Ok(Self {
            files,
            dirty: BTreeSet::new(),
        })
    }

    pub(crate) fn get(&self, path: &str) -> Option<&Entry> {
        self.files.get(path)
    }

    pub(crate) fn entries(&self) -> impl Iterator<Item = (&String, &Entry)> {
        self.files.iter()
    }

    pub(crate) fn set(&mut self, path: &str, entry: Entry) {
        if self.files.get(path) != Some(&entry) {
            self.dirty.insert(shard_of(path));
            self.files.insert(path.to_owned(), entry);
        }
    }

    pub(crate) fn remove(&mut self, path: &str) {
        if self.files.remove(path).is_some() {
            self.dirty.insert(shard_of(path));
        }
    }

    fn dirty_shards(&mut self) -> impl Iterator<Item = (usize, Value)> + '_ {
        // Seed even empty shards so deleting the last file overwrites its old record.
        let mut groups: BTreeMap<_, Vec<_>> = std::mem::take(&mut self.dirty)
            .into_iter()
            .map(|shard| (shard, Vec::new()))
            .collect();
        // Path order determines the access set indices in each shard.
        for (path, entry) in &self.files {
            if let Some(group) = groups.get_mut(&shard_of(path)) {
                group.push((path, entry));
            }
        }
        groups
            .into_iter()
            .map(|(shard, files)| (shard, encode(files)))
    }

    /// Write the shards that changed and the collection's summary; returns the revisions the
    /// records took.
    pub(crate) fn save(
        &mut self,
        cx: &Cx,
        space: &str,
        collection: &str,
        summary: &Value,
    ) -> Result<Vec<u64>, HostError> {
        let mut revs = Vec::new();
        // A run that changed nothing writes nothing: a revision for every no-op sync would bury
        // the change log, and the summary would only repeat itself.
        if self.dirty.is_empty() {
            return Ok(revs);
        }
        let now = "1970-01-01T00:00:00.000Z";
        for (shard, body) in self.dirty_shards() {
            let meta = cx.record_put(
                space,
                SHARD_KIND,
                &shard_id(collection, shard),
                body,
                bookkeeping(Sensitivity::Internal, now),
                Expect::Any,
            )?;
            revs.push(meta.rev);
        }
        let meta = cx.record_put(
            space,
            STATE_KIND,
            collection,
            summary.clone(),
            bookkeeping(Sensitivity::Internal, now),
            Expect::Any,
        )?;
        revs.push(meta.rev);
        Ok(revs)
    }
}

/// The summary record of a collection, when it has been synced.
pub(crate) fn last_sync(
    cx: &Cx,
    space: &str,
    collection: &str,
) -> Result<Option<(u64, String, Value)>, HostError> {
    Ok(cx
        .record_get(space, STATE_KIND, collection)?
        .map(|record| (record.rev, record.envelope.observed_at, record.body)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirty_shards_preserve_bytes_and_hash_each_path_at_most_once() {
        let mut state = State::default();
        let entry = Entry {
            size: 7,
            mtime_ms: 10,
            hash: Some("hash".into()),
            skip: None,
            stored: Some((vec!["space".into()], Sensitivity::Internal)),
            inherit: "key".into(),
            cfg: "cfg".into(),
        };
        // These three paths share shard 00. Access sets are numbered in path order.
        state.set(
            "0220.md",
            Entry {
                stored: Some((vec!["team".into()], Sensitivity::Restricted)),
                ..entry.clone()
            },
        );
        state.set("0178.md", entry.clone());
        state.set("0087.md", entry.clone());
        state.set("0000.md", entry.clone());
        state.remove("0000.md");

        HASHES.set(0);
        let shards: Vec<_> = state.dirty_shards().collect();
        assert!(
            HASHES.get() <= 3,
            "{} path hashes for three files",
            HASHES.get()
        );
        assert_eq!(shards.len(), 2);
        assert_eq!(shards[0].0, 0);
        assert_eq!(shards[0].1.to_string().as_bytes(),
            br#"{"files":{"0087.md":[7,10,"hash",null,0,"key","cfg"],"0178.md":[7,10,"hash",null,0,"key","cfg"],"0220.md":[7,10,"hash",null,1,"key","cfg"]},"sets":[[["space"],"internal"],[["team"],"restricted"]],"version":1}"#);
        assert_eq!(shards[1].0, 0x86);
        assert_eq!(
            shards[1].1.to_string().as_bytes(),
            br#"{"files":{},"sets":[],"version":1}"#
        );

        // The three files in shard 00 are still present but no longer dirty.
        state.set("0000.md", entry);
        assert_eq!(
            state.dirty_shards().map(|(id, _)| id).collect::<Vec<_>>(),
            [0x86]
        );
    }
}
