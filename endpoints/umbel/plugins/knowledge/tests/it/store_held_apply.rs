//! A proposal applied to a store-held collection (phase 6 section 5.8, D146): the document is the
//! source, so the apply checks the proposal against the document and writes it under
//! compare-and-set, and no file is read or written.
use crate::support;
use afd::{Actor, ActorKind};
use serde_json::{Value, json};
use support::*;

const RUNBOOK: &str =
    "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nUse the previous tag.\n";
const UPDATED: &str = "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nUse the previous release tag, then verify.\n";
const OTHER: &str =
    "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nAsk the on-call first.\n";

const AREA: &str = r#"
[plugins.knowledge.config.areas.handbook]
space = "main"
collection = "handbook"
"#;

/// `CONFIG` at version 9 with `handbook` held in the store, the sources plugin allowed to write
/// its sidecar, and the knowledge plugin's `content_write` withheld for it.
fn store_config() -> String {
    format!(
        "{}\n[principal]\nlocal_id = \"ada\"\n{AREA}",
        CONFIG
            .replacen(
                "root = \"spaces/main/handbook\"",
                "root = \"spaces/main/handbook\"\nsource = \"store\"",
                1,
            )
            .replace(
                "[plugins.knowledge.grants.content_write]\nallow = [\"main/*\", \"beta/*\"]",
                "[plugins.knowledge.grants.content_write]\nallow = [\"beta/*\"]",
            )
            .replace(
                "[plugins.sources.grants.records_write]",
                "[plugins.sources.grants.content_write]\nallow = [\"main/handbook\"]\n[plugins.sources.grants.records_write]",
            )
    )
}

fn agent_of(id: &str) -> Actor {
    Actor::new(ActorKind::Agent)
        .with_id(id)
        .with_on_behalf_of(id)
}

async fn import(fx: &Fx, force: &[&str]) {
    let imported = fx
        .cli(
            "sources-import",
            json!({ "collection": "handbook", "force": force }),
        )
        .await;
    assert_eq!(imported["success"], true, "{imported}");
    let index = fx.cli("knowledge-index", json!({ "space": "main" })).await;
    assert_eq!(index["success"], true, "{index}");
}

async fn hash_of(fx: &Fx) -> String {
    let listed = fx
        .as_actor(
            member(),
            "knowledge-list",
            json!({ "prefix": "handbook/runbook" }),
        )
        .await;
    data(&listed)["documents"][0]["contentHash"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn propose(fx: &Fx, base: &str, key: &str) -> String {
    let result = fx
        .as_actor(
            agent_of("ada"),
            "knowledge-propose",
            json!({
                "idempotency_key": key,
                "change": { "op": "update", "doc": "handbook/runbook", "baseHash": base, "content": UPDATED },
                "rationale": "The procedure changed.",
                "evidence": [{ "kind": "text", "ref": "release notes" }],
            }),
        )
        .await;
    assert_eq!(result["success"], true, "{result}");
    data(&result)["proposal"]["id"].as_str().unwrap().to_owned()
}

fn file(fx: &Fx) -> String {
    std::fs::read_to_string(fx.path("spaces/main/handbook/runbook.md")).unwrap()
}

#[tokio::test]
async fn an_approved_proposal_changes_the_document_and_no_file() {
    let fx = Fx::with(&store_config());
    fx.handbook("runbook.md", RUNBOOK);
    import(&fx, &[]).await;
    let base = hash_of(&fx).await;
    let id = propose(&fx, &base, "store-held/1").await;

    let applied = fx
        .at_terminal("knowledge-approve", json!({ "proposal": id }))
        .await;
    assert_eq!(applied["success"], true, "{applied}");
    let after = hash_of(&fx).await;
    assert_ne!(after, base, "the document changed");
    // The folder is untouched: its file is what was imported, and no content_write was needed.
    assert_eq!(file(&fx), RUNBOOK);
}

#[tokio::test]
async fn a_proposal_against_a_document_that_moved_on_is_a_conflict() {
    let fx = Fx::with(&store_config());
    fx.handbook("runbook.md", RUNBOOK);
    import(&fx, &[]).await;
    let base = hash_of(&fx).await;
    let id = propose(&fx, &base, "store-held/2").await;

    // The document moves on in the store before the approval.
    fx.handbook("runbook.md", OTHER);
    import(&fx, &["runbook.md"]).await;
    let moved = hash_of(&fx).await;
    assert_ne!(moved, base);

    let refused = fx
        .at_terminal("knowledge-approve", json!({ "proposal": id }))
        .await;
    assert_eq!(code(&refused), "PROPOSAL_CONFLICT", "{refused}");
    assert_eq!(hash_of(&fx).await, moved, "nothing was written");
    let _: &Value = &refused;
}

mod race {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use umbel_sdk::{
        CallContext, ClockServices, CollectionInfo, ConfigServices, ContentServices,
        ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
        EventServices, GraphServices, GraphWriteServices, HostError, IndexServices,
        IndexWriteServices, LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices,
        PackServices, Plugin, RandomServices, ReaderServices, RecordServices, RecordWriteServices,
    };
    use umbel_store::{
        AccessSet, ContentHash, DocMeta, Document, DocumentStore, DocumentWrite, Envelope, Expect,
        Origin, ReaderFilter, Record, RecordMeta, Rev, Sensitivity, Status, StoreError, Tier,
        Verification,
    };
    use umbel_store_embedded::{SqliteStore, StoreOptions};

    type Hook = Box<dyn FnOnce(&SqliteStore) + Send>;

    struct RacingServices {
        store: Arc<SqliteStore>,
        reader: ReaderFilter,
        collection_source: String,
        file_bytes: Arc<Mutex<Option<Vec<u8>>>>,
        put_attempts: Arc<AtomicUsize>,
        put_expects: Arc<Mutex<Vec<Expect>>>,
        on_after_approve_saved: Mutex<Option<Hook>>,
        on_before_content_replace: Mutex<Option<Hook>>,
        on_after_content_replace: Mutex<Option<Hook>>,
        on_before_put: Mutex<Option<Hook>>,
        on_after_put: Mutex<Option<Hook>>,
    }

    impl RacingServices {
        fn new(
            store: Arc<SqliteStore>,
            source: &str,
            file_bytes: Arc<Mutex<Option<Vec<u8>>>>,
        ) -> Self {
            Self {
                store,
                reader: ReaderFilter::tokens(["space", "group:platform"]).unwrap(),
                collection_source: source.to_owned(),
                file_bytes,
                put_attempts: Arc::new(AtomicUsize::new(0)),
                put_expects: Arc::new(Mutex::new(Vec::new())),
                on_after_approve_saved: Mutex::new(None),
                on_before_content_replace: Mutex::new(None),
                on_after_content_replace: Mutex::new(None),
                on_before_put: Mutex::new(None),
                on_after_put: Mutex::new(None),
            }
        }
    }

    fn map_err(err: StoreError) -> HostError {
        match err {
            StoreError::Conflict { current } => HostError::Conflict { current },
            StoreError::NotFound => HostError::NotFound("not found".to_owned()),
            StoreError::Invalid(m) => HostError::Invalid(m),
            StoreError::TooLarge(m) => HostError::TooLarge(m),
            StoreError::Busy => HostError::Busy("busy".to_owned()),
            StoreError::Corrupt(m) => HostError::Corrupt(m),
            other => HostError::Io(other.to_string()),
        }
    }

    impl ConfigServices for RacingServices {
        fn config(&self) -> Result<Value, HostError> {
            Ok(json!({
                "areas": {
                    "handbook": {
                        "space": "main",
                        "collection": "handbook",
                        "approvers": ["group:platform"],
                        "allow_self_approval": true
                    }
                }
            }))
        }
    }
    impl LogServices for RacingServices {}
    impl PackServices for RacingServices {}
    impl EventServices for RacingServices {}
    impl ClockServices for RacingServices {
        fn now_ms(&self) -> Result<i64, HostError> {
            Ok(1_767_225_600_000)
        }
    }
    impl RandomServices for RacingServices {}
    impl ContentServices for RacingServices {
        fn content_collections(&self, _space: &str) -> Result<Vec<CollectionInfo>, HostError> {
            Ok(vec![CollectionInfo {
                id: "handbook".to_owned(),
                kind: "markdown".to_owned(),
                include: vec!["**/*.md".to_owned()],
                exclude: Vec::new(),
                access: vec!["space".to_owned()],
                sensitivity: "internal".to_owned(),
                default_type: "document".to_owned(),
                strict: false,
                max_file_bytes: 16 * 1024 * 1024,
                source: self.collection_source.clone(),
            }])
        }
        fn content_read(
            &self,
            _space: &str,
            _collection: &str,
            _path: &str,
        ) -> Result<Vec<u8>, HostError> {
            self.file_bytes
                .lock()
                .unwrap()
                .clone()
                .ok_or_else(|| HostError::NotFound("file not found".to_owned()))
        }
    }
    impl ContentWriteServices for RacingServices {
        fn content_replace(
            &self,
            _space: &str,
            _collection: &str,
            _path: &str,
            bytes: &[u8],
            expect: Expect,
        ) -> Result<ContentHash, HostError> {
            if let Some(hook) = self.on_before_content_replace.lock().unwrap().take() {
                hook(&self.store);
            }
            let hash = {
                let mut guard = self.file_bytes.lock().unwrap();
                let current = guard.as_deref().map(ContentHash::of);
                let conflict = || HostError::Conflict {
                    current: current.as_ref().map(ToString::to_string),
                };
                match &expect {
                    Expect::Any => {}
                    Expect::Absent if current.is_some() => return Err(conflict()),
                    Expect::Absent => {}
                    Expect::Hash(expected) if current.as_ref() != Some(expected) => {
                        return Err(conflict());
                    }
                    Expect::Hash(_) => {}
                    Expect::Rev(_) => {
                        return Err(HostError::Invalid(
                            "content_replace does not support Expect::Rev".to_owned(),
                        ));
                    }
                }
                *guard = Some(bytes.to_vec());
                ContentHash::of(bytes)
            };
            if let Some(hook) = self.on_after_content_replace.lock().unwrap().take() {
                hook(&self.store);
            }
            Ok(hash)
        }
    }
    impl DocumentServices for RacingServices {
        fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
            self.store.get_document(id, &self.reader).map_err(map_err)
        }
        fn doc_position(&self, _space: &str, rev: Rev) -> Result<Value, HostError> {
            Ok(json!(rev))
        }
        fn reader_tokens(&self, _space: &str) -> Result<Vec<String>, HostError> {
            Ok(vec!["space".to_owned(), "group:platform".to_owned()])
        }
    }
    impl DocumentWriteServices for RacingServices {
        fn doc_put(
            &self,
            _space: &str,
            mut doc: DocumentWrite,
            expect: Expect,
        ) -> Result<DocMeta, HostError> {
            self.put_attempts.fetch_add(1, Ordering::SeqCst);
            self.put_expects.lock().unwrap().push(expect.clone());
            if let Some(hook) = self.on_before_put.lock().unwrap().take() {
                hook(&self.store);
            }
            doc.envelope.space = "main".to_owned();
            doc.envelope.observed_at = "2026-01-01T00:00:00.000Z".to_owned();
            if doc.envelope.version >= 3 && doc.envelope.delegation_chain.is_none() {
                doc.envelope.delegation_chain = Some(Vec::new());
            }
            let meta = self.store.put_document(doc, expect).map_err(map_err)?;
            if let Some(hook) = self.on_after_put.lock().unwrap().take() {
                hook(&self.store);
            }
            Ok(meta)
        }
    }
    impl RecordServices for RacingServices {
        fn record_get(
            &self,
            _space: &str,
            kind: &str,
            id: &str,
        ) -> Result<Option<Record>, HostError> {
            self.store
                .get_record("knowledge", kind, id, &self.reader)
                .map_err(map_err)
        }
    }
    impl RecordWriteServices for RacingServices {
        fn record_put(
            &self,
            _space: &str,
            kind: &str,
            id: &str,
            body: Value,
            mut envelope: Envelope,
            expect: Expect,
        ) -> Result<RecordMeta, HostError> {
            let is_approved = body.get("state").and_then(Value::as_str) == Some("approved");
            envelope.space = "main".to_owned();
            envelope.observed_at = "2026-01-01T00:00:00.000Z".to_owned();
            if envelope.version >= 3 && envelope.delegation_chain.is_none() {
                envelope.delegation_chain = Some(Vec::new());
            }
            let meta = self
                .store
                .put_record("knowledge", kind, id, body, envelope, expect)
                .map_err(map_err)?;
            if is_approved && let Some(hook) = self.on_after_approve_saved.lock().unwrap().take() {
                hook(&self.store);
            }
            Ok(meta)
        }
    }
    impl IndexServices for RacingServices {}
    impl IndexWriteServices for RacingServices {}
    impl GraphServices for RacingServices {}
    impl GraphWriteServices for RacingServices {}
    impl DeriveServices for RacingServices {}
    impl MaintenanceServices for RacingServices {}
    impl ReaderServices for RacingServices {}
    impl MemoryServices for RacingServices {}
    impl MemoryWriteServices for RacingServices {}

    fn make_doc(bytes: &str, access: &[&str], sensitivity: Sensitivity) -> DocumentWrite {
        let raw = bytes.as_bytes().to_vec();
        let access_set = AccessSet::new(access.iter().map(|s| (*s).to_owned())).unwrap();
        let envelope = Envelope {
            version: 5,
            origin: Origin::UserStated,
            space: "main".to_owned(),
            plugin: Some("knowledge".to_owned()),
            agent: None,
            principal: Some("human:ada".to_owned()),
            session: None,
            trace_id: Some("trace-seed".to_owned()),
            observed_at: "2026-01-01T00:00:00.000Z".to_owned(),
            valid_from: None,
            valid_until: None,
            confidence: None,
            authority: None,
            sources: None,
            generated: None,
            content_hash: Some(ContentHash::of(&raw).to_string()),
            derived_from: None,
            access: access_set.tokens().to_vec(),
            sensitivity: Some(sensitivity),
            redactions: None,
            constraints: None,
            confirmation: None,
            delegation_chain: None,
        };
        DocumentWrite {
            version: 1,
            id: "handbook/runbook".to_owned(),
            space: "main".to_owned(),
            collection: "handbook".to_owned(),
            path: "runbook.md".to_owned(),
            content_hash: ContentHash::of(&raw),
            size: raw.len() as u64,
            lines: bytes.lines().count() as u64,
            bytes: raw,
            frontmatter: serde_json::Map::new(),
            doc_type: "runbook".to_owned(),
            title: "Rolling back".to_owned(),
            description: None,
            tags: Vec::new(),
            aliases: Vec::new(),
            owners: Vec::new(),
            status: Status::Stable,
            stale_after: None,
            superseded_by: None,
            verification: Verification {
                tier: Tier::Unverified,
                last: None,
                count: 0,
            },
            access: access_set,
            sensitivity,
            flags: Vec::new(),
            envelope,
        }
    }

    fn seed_proposal_with_content(store: &Arc<SqliteStore>, source: &str, content: &str) -> String {
        let base = ContentHash::of(RUNBOOK.as_bytes()).to_string();
        let services = RacingServices::new(
            Arc::clone(store),
            source,
            Arc::new(Mutex::new(Some(RUNBOOK.as_bytes().to_vec()))),
        );
        let call = CallContext {
            command: "knowledge-propose".to_owned(),
            trace_id: "trace-propose".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "agent".to_owned(),
            actor_id: Some("ada".to_owned()),
            on_behalf_of: Some("ada".to_owned()),
            interface: "mcp".to_owned(),
            ..CallContext::default()
        };
        let mut cx = Cx::new(call, services);
        let outcome = umbel_plugin_knowledge::plugin().handle(
            "knowledge-propose",
            json!({
                "idempotency_key": "race-test/1",
                "change": {
                    "op": "update",
                    "doc": "handbook/runbook",
                    "baseHash": base,
                    "content": content,
                },
                "rationale": "Procedure update.",
                "evidence": [{ "kind": "text", "ref": "release notes" }],
            }),
            &mut cx,
        );
        let val = outcome.as_value().clone();
        assert_eq!(val["success"], true, "{val}");
        val["data"]["proposal"]["id"].as_str().unwrap().to_owned()
    }

    fn seed_proposal(store: &Arc<SqliteStore>, source: &str) -> String {
        seed_proposal_with_content(store, source, UPDATED)
    }

    fn run_racing_approve(competing: DocumentWrite) -> (Value, usize, Document, Record) {
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal(&store, "store");

        let put_attempts = Arc::new(AtomicUsize::new(0));
        let services = RacingServices {
            put_attempts: Arc::clone(&put_attempts),
            on_before_put: Mutex::new(Some(Box::new(move |s: &SqliteStore| {
                s.put_document(competing, Expect::Any).unwrap();
            }))),
            ..RacingServices::new(Arc::clone(&store), "store", Arc::new(Mutex::new(None)))
        };
        let call = CallContext {
            command: "knowledge-approve".to_owned(),
            trace_id: "trace-approve".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        };
        let mut cx = Cx::new(call, services);
        let outcome = umbel_plugin_knowledge::plugin().handle(
            "knowledge-approve",
            json!({ "proposal": proposal_id }),
            &mut cx,
        );
        let val = outcome.as_value().clone();
        let final_doc = store
            .get_document("handbook/runbook", &ReaderFilter::derivation())
            .unwrap()
            .unwrap();
        let final_proposal = store
            .get_record(
                "knowledge",
                "proposal",
                &proposal_id,
                &ReaderFilter::derivation(),
            )
            .unwrap()
            .unwrap();
        (
            val,
            put_attempts.load(Ordering::SeqCst),
            final_doc,
            final_proposal,
        )
    }

    #[test]
    fn a_lost_content_race_between_read_and_put_does_not_retry_and_preserves_competing_write() {
        let competing = make_doc(OTHER, &["space"], Sensitivity::Internal);
        let (outcome, attempts, final_doc, final_proposal) = run_racing_approve(competing);

        assert_eq!(outcome["success"], false, "{outcome}");
        assert_eq!(outcome["error"]["code"], "PROPOSAL_CONFLICT", "{outcome}");
        assert!(
            !outcome["error"]["suggestion"]
                .as_str()
                .unwrap_or_default()
                .contains("reject"),
            "approved proposals cannot be rejected: {outcome}"
        );
        assert_eq!(
            attempts, 1,
            "store-held apply must not retry after a lost compare-and-set race"
        );
        assert_eq!(
            final_doc.write.bytes,
            OTHER.as_bytes(),
            "competing write must be preserved"
        );
        assert_eq!(final_proposal.body["state"], "approved");
        assert!(
            final_proposal.body["result"]["error"]
                .as_str()
                .is_some_and(|e| e.contains("changed")),
            "proposal must record apply failure: {}",
            final_proposal.body
        );
    }

    #[test]
    fn a_lost_access_only_race_with_identical_bytes_preserves_tightened_access() {
        // Same bytes (`RUNBOOK`) and content hash, but tightened access and sensitivity (#3776).
        let competing = make_doc(RUNBOOK, &["group:platform"], Sensitivity::Restricted);
        let (outcome, attempts, final_doc, final_proposal) = run_racing_approve(competing);

        assert_eq!(outcome["success"], false, "{outcome}");
        assert_eq!(outcome["error"]["code"], "PROPOSAL_CONFLICT", "{outcome}");
        assert!(
            !outcome["error"]["suggestion"]
                .as_str()
                .unwrap_or_default()
                .contains("reject"),
            "approved proposals cannot be rejected: {outcome}"
        );
        assert_eq!(
            attempts, 1,
            "store-held apply must not retry after an access-only race"
        );
        assert_eq!(
            final_doc.write.access.tokens(),
            &["group:platform".to_owned()],
            "competing access-only tightening must be preserved"
        );
        assert_eq!(
            final_doc.write.sensitivity,
            Sensitivity::Restricted,
            "competing sensitivity tightening must be preserved"
        );
        assert_eq!(final_doc.write.bytes, RUNBOOK.as_bytes());
        assert_eq!(final_proposal.body["state"], "approved");
    }

    #[test]
    fn a_competing_write_installing_target_bytes_between_reads_fails_with_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal(&store, "store");

        // Between the proposal apply's first doc_get (validation) and its second doc_get (step 3),
        // a competing writer installs the exact target bytes (`UPDATED`) with tightened access.
        let competing = make_doc(UPDATED, &["group:platform"], Sensitivity::Restricted);
        let put_attempts = Arc::new(AtomicUsize::new(0));
        let services = RacingServices {
            put_attempts: Arc::clone(&put_attempts),
            on_after_approve_saved: Mutex::new(Some(Box::new(move |s: &SqliteStore| {
                s.put_document(competing, Expect::Any).unwrap();
            }))),
            ..RacingServices::new(Arc::clone(&store), "store", Arc::new(Mutex::new(None)))
        };
        let call = CallContext {
            command: "knowledge-approve".to_owned(),
            trace_id: "trace-approve-target-race".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        };
        let mut cx = Cx::new(call, services);
        let outcome = umbel_plugin_knowledge::plugin().handle(
            "knowledge-approve",
            json!({ "proposal": proposal_id }),
            &mut cx,
        );
        let val = outcome.as_value().clone();
        assert_eq!(val["success"], false, "{val}");
        assert_eq!(val["error"]["code"], "PROPOSAL_CONFLICT", "{val}");
        assert_eq!(
            put_attempts.load(Ordering::SeqCst),
            0,
            "apply must abort on revision mismatch before attempting doc_put"
        );
        let final_proposal = store
            .get_record(
                "knowledge",
                "proposal",
                &proposal_id,
                &ReaderFilter::derivation(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            final_proposal.body["state"], "approved",
            "proposal must NOT be recorded as applied to the competing revision"
        );
    }

    #[test]
    fn a_file_backed_apply_retains_expect_hash_for_existing_document() {
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal(&store, "files");

        // A concurrent metadata-only update (identical content bytes) runs right before doc_put;
        // file-backed apply uses Expect::Hash so the hash still matches and apply succeeds in 1 put.
        let metadata_only = make_doc(RUNBOOK, &["group:platform"], Sensitivity::Internal);
        let put_attempts = Arc::new(AtomicUsize::new(0));
        let put_expects = Arc::new(Mutex::new(Vec::new()));
        let services = RacingServices {
            put_attempts: Arc::clone(&put_attempts),
            put_expects: Arc::clone(&put_expects),
            on_before_put: Mutex::new(Some(Box::new(move |s: &SqliteStore| {
                s.put_document(metadata_only, Expect::Any).unwrap();
            }))),
            ..RacingServices::new(
                Arc::clone(&store),
                "files",
                Arc::new(Mutex::new(Some(RUNBOOK.as_bytes().to_vec()))),
            )
        };
        let call = CallContext {
            command: "knowledge-approve".to_owned(),
            trace_id: "trace-approve-files".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        };
        let mut cx = Cx::new(call, services);
        let outcome = umbel_plugin_knowledge::plugin().handle(
            "knowledge-approve",
            json!({ "proposal": proposal_id }),
            &mut cx,
        );
        let val = outcome.as_value().clone();
        assert_eq!(val["success"], true, "{val}");
        assert_eq!(put_attempts.load(Ordering::SeqCst), 1);
        let expects = put_expects.lock().unwrap();
        assert!(
            matches!(expects.as_slice(), [Expect::Hash(_)]),
            "file-backed apply must retain Expect::Hash for existing documents, got {expects:?}"
        );
    }

    fn approve_call(trace_id: &str) -> CallContext {
        CallContext {
            command: "knowledge-approve".to_owned(),
            trace_id: trace_id.to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        }
    }

    #[test]
    fn concurrent_file_backed_apply_applies_once_when_second_caller_loses_content_replace() {
        use std::sync::mpsc;
        use std::time::Duration;

        let timeout = Duration::from_secs(5);
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal(&store, "files");
        let file_bytes = Arc::new(Mutex::new(Some(RUNBOOK.as_bytes().to_vec())));

        let (approved_tx, approved_rx) = mpsc::channel();
        let (file_read_tx, file_read_rx) = mpsc::channel();
        let (replaced_tx, replaced_rx) = mpsc::channel();
        let (call2_done_tx, call2_done_rx) = mpsc::channel();

        let store2 = Arc::clone(&store);
        let file_bytes2 = Arc::clone(&file_bytes);
        let proposal_id2 = proposal_id.clone();
        let handle2 = std::thread::spawn(move || {
            approved_rx.recv_timeout(timeout).unwrap();
            let services2 = RacingServices {
                on_before_content_replace: Mutex::new(Some(Box::new(move |_| {
                    file_read_tx.send(()).unwrap();
                    replaced_rx.recv_timeout(timeout).unwrap();
                }))),
                ..RacingServices::new(store2, "files", file_bytes2)
            };
            let mut cx2 = Cx::new(approve_call("trace-approve-2"), services2);
            let outcome = umbel_plugin_knowledge::plugin().handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id2 }),
                &mut cx2,
            );
            let val = outcome.as_value().clone();
            call2_done_tx.send(()).unwrap();
            val
        });

        let services1 = RacingServices {
            on_after_approve_saved: Mutex::new(Some(Box::new(move |_| {
                approved_tx.send(()).unwrap();
                file_read_rx.recv_timeout(timeout).unwrap();
            }))),
            on_after_content_replace: Mutex::new(Some(Box::new(move |_| {
                replaced_tx.send(()).unwrap();
                call2_done_rx.recv_timeout(timeout).unwrap();
            }))),
            ..RacingServices::new(Arc::clone(&store), "files", Arc::clone(&file_bytes))
        };
        let mut cx1 = Cx::new(approve_call("trace-approve-1"), services1);
        let outcome1 = umbel_plugin_knowledge::plugin()
            .handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id }),
                &mut cx1,
            )
            .as_value()
            .clone();
        let outcome2 = handle2.join().unwrap();

        assert_eq!(
            outcome1["success"], true,
            "call 1: {outcome1}\ncall 2: {outcome2}"
        );
        assert_eq!(outcome1["data"]["applied"], true, "{outcome1}");
        assert_eq!(outcome2["success"], false, "{outcome2}");
        assert_eq!(outcome2["error"]["code"], "PROPOSAL_CONFLICT", "{outcome2}");
        let final_proposal = store
            .get_record(
                "knowledge",
                "proposal",
                &proposal_id,
                &ReaderFilter::derivation(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            final_proposal.body["state"], "applied",
            "{}",
            final_proposal.body
        );
        assert_eq!(
            file_bytes.lock().unwrap().as_deref(),
            Some(UPDATED.as_bytes())
        );
    }

    #[test]
    fn concurrent_store_held_apply_applies_once_when_second_caller_loses_doc_put() {
        use std::sync::mpsc;
        use std::time::Duration;

        let timeout = Duration::from_secs(5);
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal(&store, "store");

        let (approved_tx, approved_rx) = mpsc::channel();
        let (doc_read_tx, doc_read_rx) = mpsc::channel();
        let (put_done_tx, put_done_rx) = mpsc::channel();
        let (call2_done_tx, call2_done_rx) = mpsc::channel();

        let store2 = Arc::clone(&store);
        let proposal_id2 = proposal_id.clone();
        let handle2 = std::thread::spawn(move || {
            approved_rx.recv_timeout(timeout).unwrap();
            let services2 = RacingServices {
                on_before_put: Mutex::new(Some(Box::new(move |_| {
                    doc_read_tx.send(()).unwrap();
                    put_done_rx.recv_timeout(timeout).unwrap();
                }))),
                ..RacingServices::new(store2, "store", Arc::new(Mutex::new(None)))
            };
            let mut cx2 = Cx::new(approve_call("trace-store-2"), services2);
            let outcome = umbel_plugin_knowledge::plugin().handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id2 }),
                &mut cx2,
            );
            let val = outcome.as_value().clone();
            call2_done_tx.send(()).unwrap();
            val
        });

        let services1 = RacingServices {
            on_after_approve_saved: Mutex::new(Some(Box::new(move |_| {
                approved_tx.send(()).unwrap();
                doc_read_rx.recv_timeout(timeout).unwrap();
            }))),
            on_after_put: Mutex::new(Some(Box::new(move |_| {
                put_done_tx.send(()).unwrap();
                call2_done_rx.recv_timeout(timeout).unwrap();
            }))),
            ..RacingServices::new(Arc::clone(&store), "store", Arc::new(Mutex::new(None)))
        };
        let mut cx1 = Cx::new(approve_call("trace-store-1"), services1);
        let outcome1 = umbel_plugin_knowledge::plugin()
            .handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id }),
                &mut cx1,
            )
            .as_value()
            .clone();
        let outcome2 = handle2.join().unwrap();

        assert_eq!(
            outcome1["success"], true,
            "call 1: {outcome1}\ncall 2: {outcome2}"
        );
        assert_eq!(outcome1["data"]["applied"], true, "{outcome1}");
        assert_eq!(outcome2["success"], false, "{outcome2}");
        assert_eq!(outcome2["error"]["code"], "PROPOSAL_CONFLICT", "{outcome2}");
        let final_proposal = store
            .get_record(
                "knowledge",
                "proposal",
                &proposal_id,
                &ReaderFilter::derivation(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            final_proposal.body["state"], "applied",
            "{}",
            final_proposal.body
        );
        let final_doc = store
            .get_document("handbook/runbook", &ReaderFilter::derivation())
            .unwrap()
            .unwrap();
        assert_eq!(final_doc.write.bytes, UPDATED.as_bytes());
    }

    #[test]
    fn concurrent_store_held_apply_with_narrowed_access_applies_once() {
        use std::sync::mpsc;
        use std::time::Duration;

        // Proposal narrows `access` to `group:security`, which excludes the racing caller's
        // reader filter (`["space", "group:platform"]`). After Call 1 wins `doc_put`, Call 2's
        // post-conflict `doc_get` returns `None`; Call 2 must leave the `approved` record intact
        // so Call 1 can complete Step 4 (`applied`).
        const NARROWED: &str = "---\ntitle: Rolling back\ntype: runbook\naccess:\n  - group:security\n---\n# Rolling back\n\nUse the previous release tag, then verify.\n";
        let timeout = Duration::from_secs(5);
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal_with_content(&store, "store", NARROWED);

        let (approved_tx, approved_rx) = mpsc::channel();
        let (doc_read_tx, doc_read_rx) = mpsc::channel();
        let (put_done_tx, put_done_rx) = mpsc::channel();
        let (call2_done_tx, call2_done_rx) = mpsc::channel();

        let store2 = Arc::clone(&store);
        let proposal_id2 = proposal_id.clone();
        let handle2 = std::thread::spawn(move || {
            approved_rx.recv_timeout(timeout).unwrap();
            let services2 = RacingServices {
                on_before_put: Mutex::new(Some(Box::new(move |_| {
                    doc_read_tx.send(()).unwrap();
                    put_done_rx.recv_timeout(timeout).unwrap();
                }))),
                ..RacingServices::new(store2, "store", Arc::new(Mutex::new(None)))
            };
            let mut cx2 = Cx::new(approve_call("trace-narrow-2"), services2);
            let outcome = umbel_plugin_knowledge::plugin().handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id2 }),
                &mut cx2,
            );
            let val = outcome.as_value().clone();
            call2_done_tx.send(()).unwrap();
            val
        });

        let services1 = RacingServices {
            on_after_approve_saved: Mutex::new(Some(Box::new(move |_| {
                approved_tx.send(()).unwrap();
                doc_read_rx.recv_timeout(timeout).unwrap();
            }))),
            on_after_put: Mutex::new(Some(Box::new(move |_| {
                put_done_tx.send(()).unwrap();
                call2_done_rx.recv_timeout(timeout).unwrap();
            }))),
            ..RacingServices::new(Arc::clone(&store), "store", Arc::new(Mutex::new(None)))
        };
        let mut cx1 = Cx::new(approve_call("trace-narrow-1"), services1);
        let outcome1 = umbel_plugin_knowledge::plugin()
            .handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id }),
                &mut cx1,
            )
            .as_value()
            .clone();
        let outcome2 = handle2.join().unwrap();

        assert_eq!(
            outcome1["success"], true,
            "call 1: {outcome1}\ncall 2: {outcome2}"
        );
        assert_eq!(outcome1["data"]["applied"], true, "{outcome1}");
        assert_eq!(outcome2["success"], false, "{outcome2}");
        assert_eq!(outcome2["error"]["code"], "PROPOSAL_CONFLICT", "{outcome2}");
        let final_proposal = store
            .get_record(
                "knowledge",
                "proposal",
                &proposal_id,
                &ReaderFilter::derivation(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            final_proposal.body["state"], "applied",
            "{}",
            final_proposal.body
        );
        let final_doc = store
            .get_document("handbook/runbook", &ReaderFilter::derivation())
            .unwrap()
            .unwrap();
        assert_eq!(final_doc.write.bytes, NARROWED.as_bytes());
        assert_eq!(
            final_doc.write.access.tokens(),
            &["group:security".to_owned()]
        );
    }

    #[test]
    fn a_stale_apply_failure_does_not_overwrite_an_already_applied_proposal() {
        use std::sync::mpsc;
        use std::time::Duration;

        let timeout = Duration::from_secs(5);
        let dir = tempfile::tempdir().unwrap();
        let store =
            Arc::new(SqliteStore::open(dir.path(), "main", StoreOptions::default()).unwrap());
        let initial = make_doc(RUNBOOK, &["space"], Sensitivity::Internal);
        store.put_document(initial, Expect::Absent).unwrap();
        let proposal_id = seed_proposal(&store, "files");
        let file_bytes = Arc::new(Mutex::new(Some(RUNBOOK.as_bytes().to_vec())));

        let (approved_tx, approved_rx) = mpsc::channel();
        let (file_read_tx, file_read_rx) = mpsc::channel();
        let (applied_tx, applied_rx) = mpsc::channel();

        let store2 = Arc::clone(&store);
        let file_bytes2 = Arc::clone(&file_bytes);
        let proposal_id2 = proposal_id.clone();
        let handle2 = std::thread::spawn(move || {
            approved_rx.recv_timeout(timeout).unwrap();
            let services2 = RacingServices {
                on_before_content_replace: Mutex::new(Some(Box::new(move |_| {
                    file_read_tx.send(()).unwrap();
                    applied_rx.recv_timeout(timeout).unwrap();
                }))),
                ..RacingServices::new(store2, "files", file_bytes2)
            };
            let mut cx2 = Cx::new(approve_call("trace-stale-2"), services2);
            umbel_plugin_knowledge::plugin()
                .handle(
                    "knowledge-approve",
                    json!({ "proposal": proposal_id2 }),
                    &mut cx2,
                )
                .as_value()
                .clone()
        });

        let services1 = RacingServices {
            on_after_approve_saved: Mutex::new(Some(Box::new(move |_| {
                approved_tx.send(()).unwrap();
                file_read_rx.recv_timeout(timeout).unwrap();
            }))),
            ..RacingServices::new(Arc::clone(&store), "files", Arc::clone(&file_bytes))
        };
        let mut cx1 = Cx::new(approve_call("trace-stale-1"), services1);
        let outcome1 = umbel_plugin_knowledge::plugin()
            .handle(
                "knowledge-approve",
                json!({ "proposal": proposal_id }),
                &mut cx1,
            )
            .as_value()
            .clone();
        // After Call 1 finishes `applied`, an external writer modifies the file to `OTHER` so Call 2's
        // `content_replace` fails with a non-target hash and enters `apply_failed`.
        *file_bytes.lock().unwrap() = Some(OTHER.as_bytes().to_vec());
        applied_tx.send(()).unwrap();
        let outcome2 = handle2.join().unwrap();

        assert_eq!(outcome1["success"], true, "{outcome1}");
        assert_eq!(outcome2["success"], false, "{outcome2}");
        assert_eq!(outcome2["error"]["code"], "PROPOSAL_CONFLICT", "{outcome2}");
        assert!(
            outcome2["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .contains("another process decided or changed the proposal"),
            "stale apply_failed must report concurrent conflict, not stays approved: {outcome2}"
        );
        let final_proposal = store
            .get_record(
                "knowledge",
                "proposal",
                &proposal_id,
                &ReaderFilter::derivation(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            final_proposal.body["state"], "applied",
            "stale apply_failed must never overwrite an applied proposal: {}",
            final_proposal.body
        );
    }
}
