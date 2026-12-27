//! Embedded `MemoryStore::list` paging past unreadable and forgotten records (#5931).

use crate::support;
use rusqlite::Connection;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, MemoryList, MemoryOrder, ReadFlags};
use umbel_store::{MemoryStore, ReaderFilter, ScopeQuery};

const P_ADA: &str = "principal:human:ada";

struct Listed {
    ids: Vec<String>,
    pages: Vec<(Vec<String>, u64)>,
}

/// Write records `1..=count` (`count` the newest, distinct timestamps), mutate keys or rows via
/// `damage`, then list `limit` at a time.
fn list_all(
    count: u64,
    limit: u32,
    same_timestamp: bool,
    damage: impl FnOnce(&std::path::Path),
) -> Listed {
    let dir = tempfile::tempdir().expect("a directory");
    let store = support::open_memory(dir.path(), "main", support::child_options()).expect("open");
    for n in 1..=count {
        let entry = samples::memory_entry(
            n,
            "human:ada",
            &[P_ADA],
            &format!("note {n}"),
            &format!("keyed words number {n}"),
        );
        let at = if same_timestamp {
            samples::MEMORY_AT
        } else {
            samples::MEMORY_AT + n as i64
        };
        let batch = samples::memory_batch(at, vec![entry]);
        store.write(batch).expect("write");
    }
    damage(dir.path());

    let now = samples::MEMORY_AT + count as i64 + 100;
    let reader = ReaderFilter::tokens([P_ADA, "space"]).expect("a reader");
    let (mut ids, mut pages, mut after) = (Vec::new(), Vec::new(), None);
    for _ in 0..=count + 2 {
        let query = MemoryList {
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags: ReadFlags::at(now),
            order: MemoryOrder::Recorded,
            after,
            limit,
        };
        let page = store.list(&query, &reader).expect("list");
        let page_ids: Vec<String> = page.items.into_iter().map(|m| m.id).collect();
        ids.extend(page_ids.iter().cloned());
        pages.push((page_ids, page.unreadable));
        after = page.next;
        if after.is_none() {
            return Listed { ids, pages };
        }
    }
    panic!("paging did not terminate");
}

fn lose_keys(dir: &std::path::Path, lost: &[u64]) {
    let keys = Connection::open(dir.join("store/memory.keys")).expect("the key file");
    for n in lost {
        let gone = keys
            .execute(
                "DELETE FROM record_keys WHERE id = ?1",
                [samples::memory_id(*n)],
            )
            .expect("lose a key");
        assert_eq!(gone, 1);
    }
}

/// Write records 1 to 5 (5 the newest), lose the keys of `lost`, then list two at a time.
fn listed(lost: &[u64]) -> Listed {
    list_all(5, 2, false, |dir| lose_keys(dir, lost))
}

fn ids(of: &[u64]) -> Vec<String> {
    of.iter().map(|n| samples::memory_id(*n)).collect()
}

#[test]
fn control_every_record_is_listed() {
    let res = listed(&[]);
    assert_eq!(res.ids, ids(&[5, 4, 3, 2, 1]));
    assert_eq!(
        res.pages,
        vec![(ids(&[5, 4]), 0), (ids(&[3, 2]), 0), (ids(&[1]), 0)]
    );
}

#[test]
fn control_a_lost_oldest_record_ends_the_list() {
    // Lost oldest record (1) sitting right after a full final page [3, 2]: no next page follows,
    // so page 2 counts it once.
    let res = listed(&[1]);
    assert_eq!(res.ids, ids(&[5, 4, 3, 2]));
    assert_eq!(res.pages, vec![(ids(&[5, 4]), 0), (ids(&[3, 2]), 1)]);
}

#[test]
fn a_lost_newest_record_does_not_end_the_list() {
    // Lost newest record (5): counted on page 1, total = 1.
    let res = listed(&[5]);
    assert_eq!(res.ids, ids(&[4, 3, 2, 1]));
    assert_eq!(res.pages, vec![(ids(&[4, 3]), 1), (ids(&[2, 1]), 0)]);
}

#[test]
fn a_page_of_lost_records_does_not_end_the_list() {
    // Entire first page + lookahead lost (5, 4, 3): keeps scanning in the same call and returns
    // [2, 1] with unreadable = 3 and no empty page.
    let res = listed(&[5, 4, 3]);
    assert_eq!(res.ids, ids(&[2, 1]));
    assert_eq!(res.pages, vec![(ids(&[2, 1]), 3)]);
}

#[test]
fn middle_and_all_lost_records_are_counted_once() {
    // Lost middle record (3) sitting directly after page 1's last item (4): page 1 peeks past 3
    // to confirm record 2 exists, so 3 must be counted on page 2 only (never double-counted).
    let res = listed(&[3]);
    assert_eq!(res.ids, ids(&[5, 4, 2, 1]));
    assert_eq!(res.pages, vec![(ids(&[5, 4]), 0), (ids(&[2, 1]), 1)]);

    // Every record lost: returns one empty page with next: None and all 5 counted once.
    let res = listed(&[5, 4, 3, 2, 1]);
    assert_eq!(res.ids, Vec::<String>::new());
    assert_eq!(res.pages, vec![(Vec::new(), 5)]);
}

#[test]
fn damaged_seal_is_counted_without_hiding_older_records() {
    let res = list_all(5, 2, false, |dir| {
        let db = Connection::open(dir.join("store/memory.sqlite3")).expect("db");
        let id = samples::memory_id(5);
        let mut blob: Vec<u8> = db
            .query_row("SELECT sealed FROM records WHERE id = ?1", [&id], |r| {
                r.get(0)
            })
            .expect("sealed blob");
        blob[0] ^= 0xff;
        let updated = db
            .execute(
                "UPDATE records SET sealed = ?1 WHERE id = ?2",
                rusqlite::params![blob, &id],
            )
            .expect("corrupt seal");
        assert_eq!(updated, 1);
    });
    assert_eq!(res.ids, ids(&[4, 3, 2, 1]));
    assert_eq!(res.pages, vec![(ids(&[4, 3]), 1), (ids(&[2, 1]), 0)]);
}

#[test]
fn unsettled_forgotten_markers_are_skipped_uncounted_without_stopping_paging() {
    // Destroy keys with unsettled markers (as after a crash before roll-forward), leaving rows
    // in `memory.sqlite3`: forgotten rows must be skipped, stay uncounted, and not end paging.
    let mark_forgotten = |dir: &std::path::Path, erased: &[u64]| {
        let keys = Connection::open(dir.join("store/memory.keys")).expect("the key file");
        for n in erased {
            let changed = keys
                .execute(
                    "UPDATE record_keys SET key = NULL, destroyed_at = ?1, kind = 'forget', settled = 0 \
                     WHERE id = ?2",
                    rusqlite::params![samples::MEMORY_AT + 50, samples::memory_id(*n)],
                )
                .expect("destroy key");
            assert_eq!(changed, 1);
        }
    };

    let res = list_all(5, 2, false, |dir| {
        mark_forgotten(dir, &[5, 4]);
        lose_keys(dir, &[3]);
    });
    assert_eq!(res.ids, ids(&[2, 1]));
    assert_eq!(res.pages, vec![(ids(&[2, 1]), 1)]);

    // Trailing forgotten row (1) after a full final page [3, 2]: no empty trailing page.
    let res = list_all(5, 2, false, |dir| mark_forgotten(dir, &[1]));
    assert_eq!(res.ids, ids(&[5, 4, 3, 2]));
    assert_eq!(res.pages, vec![(ids(&[5, 4]), 0), (ids(&[3, 2]), 0)]);
}

#[test]
fn tied_timestamps_and_long_runs_of_lost_records_page_across_multiple_fetches() {
    // Tied `recorded_at`: ordered by `r.id ASC` (1, 2, 3, 4, 5). Losing 1, 2, 3 must still reach 4, 5.
    let tied = list_all(5, 2, true, |dir| lose_keys(dir, &[1, 2, 3]));
    assert_eq!(tied.ids, ids(&[4, 5]));
    assert_eq!(tied.pages, vec![(ids(&[4, 5]), 3)]);

    // 70 consecutive newest records lost with limit = 2 exercises multiple bounded fetches.
    let long_run = list_all(73, 2, false, |dir| {
        let lost: Vec<u64> = (4..=73).collect();
        lose_keys(dir, &lost);
    });
    assert_eq!(long_run.ids, ids(&[3, 2, 1]));
    assert_eq!(long_run.pages, vec![(ids(&[3, 2]), 70), (ids(&[1]), 0)]);
}
