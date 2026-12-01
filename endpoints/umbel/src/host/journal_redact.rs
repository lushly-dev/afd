//! The journal recorder's last look at each entry: put back what a sealed result left out, drop
//! an entry of a command declaring `secret`, and reduce a digest command's entry.

use std::collections::HashSet;
use std::sync::Arc;

use afd::{CommandRegistry, JournalRecorder};
use serde_json::Value;

use super::digest::{self, DigestCommands};
use crate::events::{ProjectingSink, Projector};
use crate::middleware;
use crate::plugins::LoadedPlugins;
use crate::positions::Stash;
use crate::workspace::Workspace;

/// The digest commands and their kept keys, fixed at seal (phase 3 section 7.1): the plugin
/// commands declared `journal.mode = "digest"`, and the built-ins journaled so
/// (`store-records-reindex`, `store-records-eval`, and `store-documents-hold`; records host
/// specification, section 12), whose kept inputs are all non-content metadata.
pub(super) fn digest_commands(loaded: &LoadedPlugins) -> DigestCommands {
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(unused_mut)
    )]
    let mut commands: DigestCommands = loaded
        .gate
        .iter()
        .filter_map(|(name, entry)| entry.digest.clone().map(|keep| (name.clone(), keep)))
        .collect();
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    for (name, kept) in [
        (
            crate::commands::STORE_RECORDS_REINDEX,
            crate::commands::STORE_RECORDS_REINDEX_KEPT,
        ),
        (
            crate::commands::STORE_RECORDS_EVAL,
            crate::commands::STORE_RECORDS_EVAL_KEPT,
        ),
        (
            crate::commands::STORE_DOCUMENTS_HOLD,
            crate::commands::STORE_DOCUMENTS_HOLD_KEPT,
        ),
    ] {
        commands.insert(
            name.to_owned(),
            kept.iter().map(|key| (*key).to_owned()).collect(),
        );
    }
    commands
}

/// The journal recorder: the outermost layer, so the stamps are in the journaled result and the
/// journal alone is enough to rebuild every stream. Its redact step first puts back the host
/// metadata a sealed result left out (phase 5 section 9.3), so every entry records it whole, then
/// reduces the entry of every digest command, on every route that records: a direct call, a batch
/// item, a pipe or pipeline step, each journaled under its own name. It drops the entry of every
/// command declaring `secret` ([`entry`]).
pub(super) fn install_journal(
    registry: &CommandRegistry,
    workspace: &Workspace,
    projector: &Arc<Projector>,
    loaded: &LoadedPlugins,
    mut digests: DigestCommands,
    stash: Arc<Stash>,
    journal: Option<&Arc<crate::journal_policy::Policies>>,
) {
    // The policies' sink sits INSIDE `ProjectingSink` so `PolicySink`'s queue mutex is held only
    // for journal persistence, never across per-space event projection (D208, D230). Without
    // policies, `ProjectingSink` wraps the segmented journal directly, fail-open as before (D66).
    let journal_sink: Arc<dyn afd::JournalSink> = match journal {
        Some(journal) => Arc::new(crate::journal_policy::PolicySink::new(
            projector.journal_only_sink(),
            journal,
            Some(Arc::clone(projector)),
        )),
        None => projector.journal_only_sink(),
    };
    let sink: Arc<dyn afd::JournalSink> =
        Arc::new(ProjectingSink::new(Arc::clone(projector), journal_sink));
    let reads = workspace.config().journal.reads;
    let commands = registry.list();
    let preview_commands: HashSet<&str> = loaded
        .gate
        .values()
        .filter_map(|entry| entry.preview.as_deref())
        .collect();
    let allowed: Option<HashSet<String>> = match reads {
        crate::workspace::JournalReads::Off => Some(
            commands
                .iter()
                .filter(|command| {
                    if command.name.starts_with("auth-") {
                        return false;
                    }
                    let gated = command.confirm_prompt.is_some()
                        || command.approval.as_ref().is_some_and(|policy| {
                            !matches!(policy, afd::ApprovalPolicy::NotRequired)
                        })
                        || loaded
                            .gate
                            .get(&command.name)
                            .is_some_and(|entry| entry.require_human || entry.person.is_some())
                        || preview_commands.contains(command.name.as_str());
                    let has_embedder_policy = journal.is_some_and(|j| j.has_policy(&command.name));
                    command.is_mutation() || gated || has_embedder_policy
                })
                .map(|command| command.name.clone())
                .collect(),
        ),
        crate::workspace::JournalReads::Digest => {
            for command in &commands {
                if !command.is_mutation() && !digests.contains_key(&command.name) {
                    digests.insert(command.name.clone(), Vec::new());
                }
            }
            None
        }
        crate::workspace::JournalReads::All => None,
    };
    let recorder = JournalRecorder::new(sink)
        .with_record_failures(workspace.config().journal.record_failures)
        .with_redact_info(move |record, info| entry(&digests, &stash, record, info.secret))
        .with_on_error(|message| tracing::error!("journal: {message}"));
    let recorder = match allowed {
        Some(allowed) => recorder.with_filter(move |name| allowed.contains(name)),
        None => recorder,
    };
    registry.set_journal(recorder);
}

/// The entry to store for `record`, or `None` for none. A sealed result's stash entry is taken
/// back first, whatever follows, so a dropped entry leaves nothing in the stash. An entry of a
/// command declaring `secret` (`spec/journal.md`) is never written, tape included: the digest
/// step reduces digest commands only and keeps tapes. So such a command's changes are never
/// projected into an event stream either; no Umbel or first-party command declares `secret`
/// today.
pub(super) fn entry(
    digests: &DigestCommands,
    stash: &Stash,
    mut record: afd::JournalRecord,
    secret: bool,
) -> Option<afd::JournalRecord> {
    restore_sealed(&mut record, stash);
    if secret {
        return None;
    }
    Some(digest::redact(digests, record))
}

/// Put back into a journal record what the plugin gate left out of a sealed result (phase 5
/// section 9.3): its `dev.umbel/changes` and record `version`, found by the reference the result
/// carries, which the record does not keep.
fn restore_sealed(record: &mut afd::JournalRecord, stash: &Stash) {
    let Some(metadata) = record.result.metadata.as_mut() else {
        return;
    };
    let Some(Value::String(reference)) = metadata.extra.remove(middleware::JOURNAL_REF_KEY) else {
        return;
    };
    let Some(mut raw) = stash.take(&reference) else {
        tracing::error!(
            "journal: a sealed result's metadata was no longer kept; its event names no changes"
        );
        return;
    };
    if let Some(version) = raw.remove("version")
        && let Some(Value::Object(found)) = metadata.extra.get_mut(crate::events::RECORD_KEY)
    {
        found.insert("version".to_owned(), version);
    }
    for (key, value) in raw {
        metadata.extra.insert(key, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use afd::{CommandResult, JournalContextDigest, JournalRecord, JournalTape, ResultMetadata};
    use serde_json::{Map, json};

    /// A record of `command` whose sealed result names `reference` in the stash.
    fn sealed(command: &str, reference: &str) -> JournalRecord {
        let mut metadata = ResultMetadata::new();
        metadata.extra.insert(
            middleware::JOURNAL_REF_KEY.to_owned(),
            Value::String(reference.to_owned()),
        );
        let mut result: CommandResult<Value> = afd::success(json!({ "key": "SECRET-KEY" }));
        result.metadata = Some(metadata);
        JournalRecord {
            timestamp: "2026-01-01T00:00:00.000Z".to_owned(),
            trace_id: None,
            idempotency_key: None,
            command: command.to_owned(),
            input: json!({ "passphrase": "hunter2" }),
            actor: None,
            context_digest: JournalContextDigest {
                hash: "sha256:00".to_owned(),
                interface: None,
            },
            context: None,
            context_omitted: None,
            output_budget: None,
            result,
            duration_ms: 0.0,
            tape: Some(JournalTape {
                clock: vec![],
                random: vec![0.5],
                truncated: false,
            }),
        }
    }

    fn stashed(stash: &Stash, reference: &str) {
        let mut raw = Map::new();
        raw.insert(
            "dev.umbel/changes".to_owned(),
            json!([{ "op": "SECRET-CHANGE" }]),
        );
        stash.put(reference, raw);
    }

    #[test]
    fn a_secret_entry_is_dropped_and_its_stash_entry_drained() {
        let stash = Stash::default();
        stashed(&stash, "ref-secret");
        let kept = entry(
            &DigestCommands::new(),
            &stash,
            sealed("vault-unlock", "ref-secret"),
            true,
        );
        assert_eq!(kept, None);
        assert!(
            stash.take("ref-secret").is_none(),
            "the stash entry was drained"
        );
    }

    #[test]
    fn any_other_entry_gets_its_stash_entry_back() {
        let stash = Stash::default();
        stashed(&stash, "ref-plain");
        let kept = entry(
            &DigestCommands::new(),
            &stash,
            sealed("vault-peek", "ref-plain"),
            false,
        )
        .expect("an entry");
        let extra = &kept.result.metadata.as_ref().unwrap().extra;
        assert!(!extra.contains_key(middleware::JOURNAL_REF_KEY));
        assert_eq!(
            extra["dev.umbel/changes"],
            json!([{ "op": "SECRET-CHANGE" }])
        );
        assert!(stash.take("ref-plain").is_none());
    }
}
