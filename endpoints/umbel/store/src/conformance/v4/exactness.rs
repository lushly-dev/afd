//! Group `exactness` (phase 6 section 3.2 for knowledge, moved here from the embedded backend's
//! `partitioned_stats.rs`): differential probes, each read run before and after documents a
//! reader cannot read are written, indexed, changed and deleted, compared byte for byte, scores,
//! positions and snippets included; and every ordering of ids by the bytes of their UTF-8.

use super::super::{CaseResult, Ctx, Env, ensure, ensure_eq, pass, reader, samples, skip};
use crate::{
    ChunkHit, Expect, IndexChunk, IndexFilters, IndexQuery, ListQuery, ReaderFilter, Rev,
    SearchIndex,
};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    ("unreadable_chunks_change_no_byte_of_a_search", search),
    ("a_prefix_expands_over_readable_terms_only", prefix),
    ("statistics_exclude_deleted_chunks", deleted),
    ("ties_break_by_document_id_whatever_the_segments", ties),
    ("snippet_weights_come_from_readable_chunks", snippets),
    (
        "unreadable_documents_change_no_list_count_or_head",
        documents,
    ),
    ("ids_order_by_their_bytes", byte_order),
];

fn bo() -> ReaderFilter {
    reader(&["space", "principal:human:bo"])
}

fn ada() -> ReaderFilter {
    reader(&["space", "principal:human:ada"])
}

fn ask(text: &str) -> IndexQuery {
    IndexQuery {
        text: text.to_owned(),
        filters: IndexFilters::default(),
        limit: 50,
    }
}

fn chunk(doc: &str, ordinal: u32, title: &str, body: &str, access: &[&str]) -> IndexChunk {
    let mut chunk = samples::chunk(doc, ordinal, title, body, access);
    chunk.tags = vec!["ops".into(), format!("tag-{}", body.len() % 3)];
    chunk.description = Some(format!("about {title}"));
    if let serde_json::Value::Object(meta) =
        serde_json::json!({ "team": if body.len().is_multiple_of(2) { "ops" } else { "dev" } })
    {
        chunk.meta = meta;
    }
    chunk
}

type Docs = Vec<(String, Vec<IndexChunk>)>;

fn one(doc: &str, title: &str, body: &str, access: &[&str]) -> (String, Vec<IndexChunk>) {
    (doc.to_owned(), vec![chunk(doc, 0, title, body, access)])
}

/// Replace each document with its chunks, in one commit at `applied`.
fn commit(index: &dyn SearchIndex, docs: Docs, applied: Rev) -> Result<(), String> {
    let mut writer = index.writer().ctx("a writer")?;
    for (doc, chunks) in docs {
        writer.replace(&doc, chunks).ctx("replace")?;
    }
    writer.commit(applied).ctx("commit")
}

/// What the reader sees, as bytes: every hit with its score, snippet and chunk.
fn seen(
    index: &dyn SearchIndex,
    query: &IndexQuery,
    reader: &ReaderFilter,
) -> Result<String, String> {
    let hits: Vec<ChunkHit> = index.search(query, reader).ctx("search")?;
    serde_json::to_string(&hits).map_err(|e| e.to_string())
}

fn all_seen(index: &dyn SearchIndex, reader: &ReaderFilter) -> Result<Vec<String>, String> {
    queries().iter().map(|q| seen(index, q, reader)).collect()
}

/// Bare terms, phrases, fields, boosts, raw and meta fields, prefixes, exclusions and filters.
fn queries() -> Vec<IndexQuery> {
    let mut all: Vec<IndexQuery> = [
        "rollout",
        "rollout canary fleet",
        "\"canary release\"",
        "\"canary fleet\"~3",
        "title:rollout^2 body:canary",
        "tags:ops rollout",
        "meta.team:ops",
        "description:rollout",
        "rol*",
        "\"canary rel\"*",
        "fleet -canary",
        "+rollout plan",
        "path:runbook",
    ]
    .iter()
    .map(|text| ask(text))
    .collect();
    all.push(IndexQuery {
        filters: IndexFilters {
            tags: vec!["ops".into()],
            ..IndexFilters::default()
        },
        ..ask("rollout fleet")
    });
    all.push(IndexQuery {
        limit: 2,
        ..ask("rollout canary")
    });
    all
}

fn visible() -> Docs {
    vec![
        one(
            "a/runbook",
            "Rollout runbook",
            "The rollout starts with a canary release, then the fleet follows.",
            &["space"],
        ),
        one(
            "a/plan",
            "Plan",
            "A rollout plan for the quarter: canary first, fleet later, rollback ready.",
            &["principal:human:bo"],
        ),
        (
            "a/long".to_owned(),
            vec![
                chunk(
                    "a/long",
                    0,
                    "Fleet notes",
                    "Fleet fleet fleet. The canary release went well.",
                    &["space"],
                ),
                chunk(
                    "a/long",
                    1,
                    "Fleet notes",
                    "Rolling restarts of the fleet; the rollout paused once.",
                    &["space"],
                ),
            ],
        ),
        one(
            "b/other",
            "Unrelated",
            "Nothing here mentions the deploy words at all.",
            &["space", "principal:human:ada"],
        ),
    ]
}

/// Ada's documents: the same vocabulary many times over and long bodies, so every statistic
/// would move if a hidden chunk counted; and more distinct `rol` terms than a prefix expands
/// into, all sorting before every readable one.
fn hidden(round: usize) -> Docs {
    let mut docs = Vec::new();
    for n in 0..20 {
        let body = format!(
            "rollout canary release fleet canary canary rollout plan {} {}",
            "secret ".repeat(n * 7 + round),
            "fleet ".repeat(n % 5)
        );
        docs.push(one(
            &format!("h/secret-{round}-{n}"),
            "Rollout secret",
            &body,
            &["principal:human:ada"],
        ));
    }
    let terms: Vec<String> = (0..300).map(|n| format!("rolaa{round}x{n:03}")).collect();
    docs.push(one(
        &format!("h/prefixes-{round}"),
        "Prefixes",
        &terms.join(" "),
        &["principal:human:ada"],
    ));
    docs.push(one(
        &format!("h/runbook-{round}"),
        "Runbook",
        "a canary release of the runbook, hidden",
        &["group:sec"],
    ));
    docs
}

fn search(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(index) = f.stores.index.clone() else {
        return skip("this backend has no search index");
    };
    let mut docs = visible();
    let rest = docs.split_off(2);
    commit(&*index, docs, 1)?;
    commit(&*index, rest, 2)?;
    let before = all_seen(&*index, &bo())?;
    let ada_before = all_seen(&*index, &ada())?;
    ensure(
        before.iter().any(|hits| hits.contains("\"score\"")),
        "the readable set matches",
    )?;
    // Hidden writes in several commits (several segments), a change and deletes of hidden chunks.
    for round in 0..3 {
        commit(&*index, hidden(round), 3 + round as u64)?;
    }
    commit(
        &*index,
        vec![one(
            "h/secret-0-3",
            "Rollout secret",
            "rollout rollout rollout canary changed",
            &["principal:human:ada"],
        )],
        6,
    )?;
    commit(
        &*index,
        vec![
            ("h/secret-0-1".to_owned(), Vec::new()),
            ("h/secret-1-2".to_owned(), Vec::new()),
            ("h/prefixes-2".to_owned(), Vec::new()),
        ],
        7,
    )?;
    for (query, expected) in queries().iter().zip(&before) {
        ensure_eq(
            &seen(&*index, query, &bo())?,
            expected,
            &format!(
                "`{}`: bo's results moved with what he cannot read",
                query.text
            ),
        )?;
    }
    // Ada reads the hidden chunks: her results move, so the queries do reach them.
    ensure(
        all_seen(&*index, &ada())? != ada_before,
        "the hidden chunks match the queries",
    )?;
    pass()
}

fn prefix(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(index) = f.stores.index.clone() else {
        return skip("this backend has no search index");
    };
    commit(&*index, visible(), 1)?;
    // 600 hidden `rol` terms, all sorting before `rollout`.
    commit(&*index, hidden(0), 2)?;
    commit(&*index, hidden(1), 3)?;
    let hits = index.search(&ask("body:rol*"), &bo()).ctx("search")?;
    let docs: Vec<&str> = hits.iter().map(|h| h.doc.as_str()).collect();
    for doc in ["a/runbook", "a/plan", "a/long"] {
        ensure(
            docs.contains(&doc),
            &format!("{doc} in bo's prefix search {docs:?}"),
        )?;
    }
    // Ada's expansion is capped at 256 readable terms, the first in byte order: hers.
    let hers = index.search(&ask("body:rol*"), &ada()).ctx("search")?;
    ensure(
        !hers.is_empty() && hers.iter().all(|h| h.doc.starts_with("h/prefixes-")),
        "ada's prefix expands into the first 256 terms she can read",
    )?;
    // Exactly 256: her 256th readable term (in byte order) is matched, her 257th is not.
    let g = env.fresh()?;
    let witness = g.stores.index.clone().ok_or("no second index")?;
    let first: Vec<String> = (0..255).map(|n| format!("zzaa{n:03}")).collect();
    commit(
        &*witness,
        vec![
            one(
                "w/first",
                "First",
                &first.join(" "),
                &["principal:human:ada"],
            ),
            one("w/term-256", "Witness", "zzab", &["principal:human:ada"]),
            one("w/term-257", "Witness", "zzac", &["principal:human:ada"]),
            one("w/hidden", "Hidden", "zzaa", &["group:sec"]),
        ],
        1,
    )?;
    let docs: Vec<String> = witness
        .search(&ask("body:zz*"), &ada())
        .ctx("search")?
        .into_iter()
        .map(|h| h.doc)
        .collect();
    ensure(
        docs.contains(&"w/term-256".to_owned()) && !docs.contains(&"w/term-257".to_owned()),
        &format!("ada's prefix stops after her 256th term: {docs:?}"),
    )?;
    pass()
}

fn deleted(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(index) = f.stores.index.clone() else {
        return skip("this backend has no search index");
    };
    let fresh = env.fresh()?;
    let clean = fresh.stores.index.clone().ok_or("no second index")?;
    // Documents bo reads too, in the same commit as the ones kept, then deleted.
    let mut docs = visible();
    docs.extend((0..20).map(|n| {
        one(
            &format!("c/gone-{n}"),
            "Rollout",
            &"rollout canary fleet plan ".repeat(n + 1),
            &["space"],
        )
    }));
    commit(&*index, docs, 1)?;
    commit(
        &*index,
        (0..20)
            .map(|n| (format!("c/gone-{n}"), Vec::new()))
            .collect(),
        2,
    )?;
    commit(&*clean, visible(), 1)?;
    // The deleted chunks are not live, where the backend says how many are.
    if let (Some(admin), Some(clean_admin)) = (&f.stores.admin, &fresh.stores.admin) {
        let everyone = super::super::everyone();
        let clean_count = clean_admin.show(&everyone, false).ctx("show")?.index.chunks;
        ensure(clean_count > 0, "a store holding chunks counts them")?;
        ensure_eq(
            admin.show(&everyone, false).ctx("show")?.index.chunks,
            clean_count,
            "the live chunks after the deletes, as a store that never held them",
        )?;
    }
    for query in queries() {
        ensure_eq(
            seen(&*index, &query, &bo())?,
            seen(&*clean, &query, &bo())?,
            &format!("`{}`: a deleted chunk still counts", query.text),
        )?;
    }
    pass()
}

fn ties(env: &Env<'_>) -> CaseResult {
    const TIED: usize = 2_100;
    let tied = |n: usize| one(&format!("t/tie-{n:05}"), "Tie", "zebra stripes", &["space"]);
    let build = |with_hidden: bool| -> Result<(super::super::Fresh, std::sync::Arc<dyn SearchIndex>), String> {
        let f = env.fresh()?;
        let index = f.stores.index.clone().ok_or("no search index")?;
        let mut applied = 0;
        for batch in (0..TIED).rev().collect::<Vec<_>>().chunks(700) {
            applied += 1;
            commit(&*index, batch.iter().map(|&n| tied(n)).collect(), applied)?;
            if with_hidden {
                applied += 1;
                let hidden = (0..50)
                    .map(|n| {
                        one(
                            &format!("h/zebra-{applied}-{n}"),
                            "Zebra",
                            "zebra stripes zebra",
                            &["principal:human:ada"],
                        )
                    })
                    .collect();
                commit(&*index, hidden, applied)?;
            }
        }
        Ok((f, index))
    };
    if env.fresh()?.stores.index.is_none() {
        return skip("this backend has no search index");
    }
    let (_plain_dir, plain) = build(false)?;
    let (_mixed_dir, mixed) = build(true)?;
    let first: Vec<String> = (0..10).map(|n| format!("t/tie-{n:05}")).collect();
    for text in ["zebra", "zeb*", "body:zebra stripes"] {
        let query = IndexQuery {
            limit: 10,
            ..ask(text)
        };
        let hits = mixed.search(&query, &bo()).ctx("search")?;
        let docs: Vec<String> = hits.iter().map(|h| h.doc.clone()).collect();
        ensure_eq(
            docs,
            first.clone(),
            &format!("`{text}`: the first ties by document id"),
        )?;
        ensure_eq(
            seen(&*mixed, &query, &bo())?,
            seen(&*plain, &query, &bo())?,
            &format!("`{text}`: ties moved with the segments"),
        )?;
    }
    pass()
}

fn snippets(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(index) = f.stores.index.clone() else {
        return skip("this backend has no search index");
    };
    // Two fragments far apart: for bo `zebra` is rare and `yak` common, so the snippet shows the
    // `zebra` fragment.
    let body = format!(
        "The zebra crossed here. {} The yak stayed there.",
        "Filler words go on and on. ".repeat(30)
    );
    let mut docs = vec![one("a/target", "Target", &body, &["space"])];
    for n in 0..5 {
        docs.push(one(
            &format!("a/yak-{n}"),
            "Yaks",
            "a yak, another yak",
            &["space"],
        ));
    }
    commit(&*index, docs, 1)?;
    let snippet = |reader: &ReaderFilter| -> Result<String, String> {
        index
            .search(&ask("zebra yak"), reader)
            .ctx("search")?
            .into_iter()
            .find(|h| h.doc == "a/target")
            .and_then(|h| h.snippet)
            .ok_or_else(|| "no snippet for the target".to_owned())
    };
    let before = snippet(&bo())?;
    // Matches are marked `**` (phase 2's snippet): for bo the rare `zebra` fragment is shown.
    ensure(
        before.contains("**zebra**"),
        &format!("bo's snippet: {before}"),
    )?;
    commit(
        &*index,
        (0..40)
            .map(|n| {
                one(
                    &format!("h/zebra-{n}"),
                    "Zebras",
                    "zebra zebra",
                    &["principal:human:ada"],
                )
            })
            .collect(),
        2,
    )?;
    ensure_eq(
        snippet(&bo())?,
        before,
        "bo's snippet moved with ada's documents",
    )?;
    // Ada reads the hidden documents: `zebra` is common for her, and `yak` the rare word.
    let hers = snippet(&ada())?;
    ensure(
        hers.contains("**yak**"),
        &format!("ada's weights are hers: {hers}"),
    )?;
    pass()
}

/// Lists, counts, changes and heads for one reader.
fn document_view(
    env_stores: &super::super::Stores,
    reader: &ReaderFilter,
) -> Result<String, String> {
    let d = &*env_stores.documents;
    let docs = d.list_documents(&ListQuery::all(500), reader).ctx("list")?;
    let changes = d.changes(0, 1000, reader, None).ctx("changes")?;
    let records = d
        .list_records("exact", "note", None, 500, reader)
        .ctx("records")?;
    let mut out = format!("{:?}\n{:?}\n{:?}\n", docs.items, records.items, changes);
    // The readable head as of each of bo's own changes: it moves only with what he reads.
    for change in &changes {
        out.push_str(&format!(
            "{} ",
            d.last_readable_document(change.rev, reader)
                .ctx("last_readable_document")?
        ));
    }
    let head = d.head().ctx("head")?;
    out.push_str(&format!(
        "\nat the head {}",
        d.last_readable_document(head, reader)
            .ctx("last_readable_document")?
    ));
    if let Some(admin) = &env_stores.admin {
        let show = admin.show(reader, false).ctx("show")?;
        out.push_str(&format!("\n{:?}", show.counts));
    }
    Ok(out)
}

fn documents(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let d = &*f.stores.documents;
    let put = |id: &str, access: &[&str], text: &str| -> Result<(), String> {
        d.put_document(samples::document(id, access, text, "t"), Expect::Any)
            .ctx("put_document")?;
        d.put_record(
            "exact",
            "note",
            id,
            serde_json::json!({ "text": text }),
            samples::envelope(access, "t", "2026-11-02T10:00:00.000Z"),
            Expect::Any,
        )
        .ctx("put_record")
        .map(drop)
    };
    put("notes/visible-1", &["space"], "one")?;
    put("notes/bo", &["principal:human:bo"], "bo's")?;
    put("notes/visible-2", &["space"], "two")?;
    let readable_before = document_view(&f.stores, &bo())?;
    // Hidden documents written, changed and deleted, between and after bo's.
    for n in 0..5 {
        put(
            &format!("hidden/ada-{n}"),
            &["principal:human:ada"],
            "hidden",
        )?;
    }
    put("hidden/ada-1", &["principal:human:ada"], "hidden, changed")?;
    d.delete_document(
        "hidden/ada-2",
        Expect::Any,
        samples::envelope(&["principal:human:ada"], "t", "2026-11-02T10:00:00.000Z"),
    )
    .ctx("delete")?;
    let after = document_view(&f.stores, &bo())?;
    // The changes after bo's carry new revisions he cannot see; his view of what he can read
    // is the same, and his readable head the same as of each of his changes.
    ensure_eq(
        after,
        readable_before,
        "bo's lists, records, changes and counts",
    )?;
    pass()
}

fn byte_order(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let d = &*f.stores.documents;
    // Written in an order that is neither byte order nor any collation's.
    let ids = [
        "ord/z",
        "ord/Ä",
        "ord/a",
        "ord/B",
        "ord/日本",
        "ord/ä",
        "ord/A",
        "ord/e\u{301}",
        "ord/é",
        "ord/b",
    ];
    for id in ids {
        d.put_document(
            samples::document(id, &["space"], "order", "t"),
            Expect::Absent,
        )
        .ctx("put_document")?;
        d.put_record(
            "ord",
            "note",
            id,
            serde_json::json!({}),
            samples::envelope(&["space"], "t", "2026-11-02T10:00:00.000Z"),
            Expect::Absent,
        )
        .ctx("put_record")?;
    }
    let mut sorted: Vec<&str> = ids.to_vec();
    sorted.sort_unstable_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    let everyone = super::super::everyone();
    // Listed one page at a time, so paging follows the same order.
    let mut listed = Vec::new();
    let mut query = ListQuery {
        prefix: Some("ord/".to_owned()),
        ..ListQuery::all(3)
    };
    loop {
        let page = d.list_documents(&query, &everyone).ctx("list")?;
        listed.extend(page.items.iter().map(|m| m.id.clone()));
        match page.next {
            Some(next) => query.after = Some(next),
            None => break,
        }
    }
    ensure_eq(
        listed,
        sorted.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>(),
        "documents",
    )?;
    let records = d
        .list_records("ord", "note", None, 500, &everyone)
        .ctx("records")?;
    ensure_eq(
        records
            .items
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        sorted.clone(),
        "records",
    )?;
    if let Some(index) = &f.stores.index {
        let head = d.head().ctx("head")?;
        let mut writer = index.writer().ctx("writer")?;
        for id in ids {
            writer
                .replace(
                    &id.to_owned(),
                    vec![samples::chunk(id, 0, "Order", "tied words", &["space"])],
                )
                .ctx("replace")?;
        }
        writer.commit(head).ctx("commit")?;
        let hits = index.search(&ask("tied"), &everyone).ctx("search")?;
        ensure_eq(
            hits.iter().map(|h| h.doc.as_str()).collect::<Vec<_>>(),
            sorted,
            "tied search hits",
        )?;
    }
    pass()
}
