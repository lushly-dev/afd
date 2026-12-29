//! Shared fixture builders for `umbel_sdk::testing` integration tests.

#![allow(dead_code)]

use serde_json::{Map, json};
use umbel_sdk::umbel_store::memory::MemoryScope;
use umbel_sdk::umbel_store::{
    AccessSet, ContentHash, DocumentWrite, Envelope, IndexChunk, MemoryClass, MemoryWrite,
    Sensitivity, Status, Tier, Verification,
};

pub(crate) fn sample_envelope(space: &str, authority: Option<&str>) -> Envelope {
    Envelope::from_value(json!({
        "version": 5,
        "origin": "user-stated",
        "space": space,
        "plugin": "test",
        "agent": null,
        "principal": "human:ada",
        "session": null,
        "traceId": "trace-1",
        "observedAt": "2026-12-01T00:00:00.000Z",
        "validFrom": null,
        "validUntil": null,
        "confidence": null,
        "authority": authority,
        "sources": null,
        "generated": null,
        "contentHash": null,
        "derivedFrom": null,
        "access": ["space"],
        "sensitivity": "internal"
    }))
    .unwrap()
}

pub(crate) fn sample_doc(space: &str, collection: &str, path: &str, body: &[u8]) -> DocumentWrite {
    let id = format!("{collection}/{}", path.trim_end_matches(".md"));
    let access = AccessSet::new(["space"]).unwrap();
    DocumentWrite {
        version: 1,
        id,
        space: space.to_owned(),
        collection: collection.to_owned(),
        path: path.to_owned(),
        content_hash: ContentHash::of(body),
        bytes: body.to_vec(),
        frontmatter: Map::new(),
        doc_type: "guide".to_owned(),
        title: format!("Title for {path}"),
        description: Some("A sample doc".to_owned()),
        tags: vec!["rust".to_owned()],
        aliases: Vec::new(),
        owners: Vec::new(),
        status: Status::Stable,
        stale_after: None,
        superseded_by: None,
        verification: Verification {
            tier: Tier::Human,
            last: None,
            count: 1,
        },
        access,
        sensitivity: Sensitivity::Internal,
        flags: Vec::new(),
        size: body.len() as u64,
        lines: 1,
        envelope: sample_envelope(space, None),
    }
}

pub(crate) fn sample_chunk(doc: &str, ordinal: u32, body: &str, tags: &[&str]) -> IndexChunk {
    IndexChunk {
        doc: doc.to_owned(),
        ordinal,
        line_start: 1,
        line_end: 3,
        heading_path: vec!["Intro".to_owned()],
        chunk_hash: ContentHash::of(body.as_bytes()).as_str().to_owned(),
        body: body.to_owned(),
        title: format!("Title {doc}"),
        aliases: Vec::new(),
        description: None,
        code: None,
        tags: tags.iter().map(|t| (*t).to_owned()).collect(),
        owners: Vec::new(),
        doc_type: "guide".to_owned(),
        collection: "docs".to_owned(),
        status: "stable".to_owned(),
        verified: "human".to_owned(),
        sensitivity: "internal".to_owned(),
        lang: None,
        path: format!("{doc}.md"),
        updated: Some("2026-12-01T00:00:00.000Z".to_owned()),
        stale_after: None,
        meta: Map::new(),
        access: AccessSet::new(["space"]).unwrap(),
    }
}

pub(crate) fn sample_memory_write(
    space: &str,
    id: &str,
    subject: &str,
    text: &str,
    at: i64,
    expires_at: i64,
) -> MemoryWrite {
    MemoryWrite {
        id: id.to_owned(),
        class: MemoryClass::Semantic,
        scope: MemoryScope {
            space: space.to_owned(),
            project: Some("umbel".to_owned()),
            principal: "human:ada".to_owned(),
            agent: None,
            session: Some("sess-1".to_owned()),
        },
        subject: subject.to_owned(),
        text: text.to_owned(),
        tags: vec!["pref".to_owned()],
        access: AccessSet::new(["space"]).unwrap(),
        sensitivity: Sensitivity::Internal,
        flags: Vec::new(),
        valid_from: at,
        valid_until: None,
        expires_at,
        supersedes: Vec::new(),
        renew: None,
        envelope: Envelope {
            session: Some("sess-1".to_owned()),
            valid_from: Some(umbel_store::memory::format_instant(at)),
            ..sample_envelope(space, Some("agent"))
        },
    }
}
