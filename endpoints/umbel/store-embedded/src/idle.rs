//! The connections a store keeps open between operations, and how a step that deletes the
//! store's files has them closed first, in this process and in any other (#4520).
//!
//! Opening a SQLite connection costs about 10 ms on Windows, so a store that opens one per
//! operation is several times slower there. But SQLite opens its files without
//! `FILE_SHARE_DELETE`, so on Windows an idle connection stops a move, a retirement or a rollback
//! from deleting the file (#3738). So, on Windows, idle connections are kept only under a lease:
//!
//! - While a set keeps an idle connection it holds `handle.lock` shared, taken without waiting
//!   when its first connection is put back. Every operation that puts one back holds `move.lock`
//!   (shared, or exclusively for its own step), so no other process's step that deletes files is
//!   under way then; if the lock cannot be had at once, the connection is closed, not kept.
//! - A set idle for [`IDLE_FOR`] (or a quarter of its lock timeout, if less) is closed by one
//!   background thread, which then gives the lease back. Retirement, its roll-forward and a move
//!   target's `prepare` Step 0 take `move.lock` exclusively first, so no process can run an
//!   operation and refresh a set; each then waits for `handle.lock` exclusively
//!   ([`crate::move_state::lock_handle_exclusive`]) and gets it once every other process's sets
//!   have lapsed. That is inside its lock timeout when the processes share `store.lock_timeout_ms`,
//!   as processes on one workspace do: a step whose timeout is under [`IDLE_FOR`] can find another
//!   process's set still held, and answers `Busy`, as it does for a live snapshot.
//! - This process's own sets are closed at once by [`close_space`], which
//!   [`crate::move_state::lock_handle_exclusive`] and
//!   [`crate::move_state::close_space_handles`] call before a step goes on, and which a step that
//!   deletes files without `handle.lock` calls itself: an import's rollback and its crash cleanup
//!   (the files they remove were created under the import's exclusive `move.lock`, and while its
//!   mark stands every other process's open of them is refused), and the host's undo of a failed
//!   restore (`crate::close_idle_connections`). A `store-restore` holds `move.lock` exclusively from
//!   placing the files to the undo, so no other process opened them; a `workspace-restore` holds
//!   only the journal's and the spaces' projection locks, so its undo assumes no other process
//!   used a space being restored.
//!
//! Elsewhere an open file can be unlinked, so idle connections are kept as they always were,
//! without a lease or a timer.
//!
//! The same property saves opening a connection to check which file a path names. The move gate
//! and the host's identity probe read a database's `meta` by its path on every operation, because
//! elsewhere a connection can outlive its file's name. Where an open file stays at its path
//! ([`OPEN_FILES_STAY`]), a set notes the identity (volume and file index) of the file each of its
//! connections opened ([`Idle::connect`]). While the path still names that file
//! ([`is_file_at`]), the gate takes the operation's own connection as the file at the path, and a
//! read by path ([`crate::move_state::read_db_meta_unlocked`]) borrows one of this process's idle
//! connections to that file ([`with_idle_connection`]) before it opens one. A link anywhere on the
//! path can be pointed elsewhere while the file stays open, so the path alone is not enough.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use rusqlite::Connection;

use crate::move_state::SpaceHandleLock;

/// Whether an open file stays at its path: on Windows a file SQLite has open cannot be deleted,
/// renamed or replaced, so a connection is to the file at the path it was opened at for as long
/// as it is open. Elsewhere the path can come to name another file.
pub(crate) const OPEN_FILES_STAY: bool = cfg!(windows);

/// Whether idle connections are kept under a lease: where an open file cannot be deleted.
const LEASED: bool = OPEN_FILES_STAY;

/// How long a leased set keeps its idle connections after its last use.
pub(crate) const IDLE_FOR: Duration = Duration::from_millis(500);

/// The idle items (connections) of one store file, under a lease on its space where [`LEASED`].
pub(crate) struct Idle<T: Send + 'static> {
    inner: Arc<Inner<T>>,
}

struct Inner<T> {
    space_dir: PathBuf,
    max: usize,
    leased: bool,
    /// The busy timeout its connections were given: only a read that waits as long borrows one.
    timeout: Duration,
    idle_for: Duration,
    /// The database file under `store/` a read by path may borrow from, and how to list the set
    /// for it once it holds a lease ([`Idle::for_file`]).
    lends: Option<Lends<T>>,
    /// The file its connections opened ([`Idle::connect`]).
    file: Mutex<Identity>,
    registered: Mutex<bool>,
    /// Held across a close, from taking the items to giving the lease back, so a close that
    /// finds the set already being closed returns only once its files are.
    closing: Mutex<()>,
    state: Mutex<State<T>>,
}

/// A database file's name, and how to list a set as a lender for it.
type Lends<T> = (&'static str, fn(&Arc<Inner<T>>, &'static str));

/// A file's identity: its volume's serial number and its 128-bit id on that volume.
pub(crate) type FileId = (u64, u128);

/// The file a set's connections opened.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Identity {
    /// No connection has noted one yet.
    Unopened,
    /// Every connection noted so far opened this file.
    Is(FileId),
    /// A connection's file could not be read, or differed from another's: kept for the set's life.
    Unknown,
}

struct State<T> {
    items: Vec<T>,
    lease: Option<SpaceHandleLock>,
    last_used: Instant,
}

impl<T: Send + 'static> Idle<T> {
    /// A set for a file under `space_dir`, keeping at most `max` items, whose operations wait at
    /// most `timeout` for a lock.
    pub(crate) fn new(space_dir: &Path, max: usize, timeout: Duration) -> Self {
        Self::with_lease(space_dir, max, timeout, LEASED)
    }

    fn with_lease(space_dir: &Path, max: usize, timeout: Duration, leased: bool) -> Self {
        Self::build(space_dir, max, timeout, leased, None)
    }

    fn build(
        space_dir: &Path,
        max: usize,
        timeout: Duration,
        leased: bool,
        lends: Option<Lends<T>>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                space_dir: space_dir.to_path_buf(),
                max,
                leased,
                timeout,
                idle_for: IDLE_FOR.min(timeout / 4),
                lends,
                file: Mutex::new(Identity::Unopened),
                registered: Mutex::new(false),
                closing: Mutex::new(()),
                state: Mutex::new(State {
                    items: Vec::new(),
                    lease: None,
                    last_used: Instant::now(),
                }),
            }),
        }
    }

    /// An idle item, if one is kept.
    pub(crate) fn take(&self) -> Option<T> {
        self.inner.lock().items.pop()
    }

    /// Keep `item` for the next operation, or close it when the set is full or, where leased,
    /// the lease cannot be had at once. The caller holds `move.lock`.
    pub(crate) fn put(&self, item: T) {
        put(&self.inner, item);
    }

    /// Close every idle item and give the lease back.
    pub(crate) fn clear(&self) {
        self.inner.clear();
    }
}

impl Idle<Connection> {
    /// A set of connections to `file` (a file name under `space_dir`'s `store/`), given a busy
    /// timeout of `timeout`, which a read of its `meta` by path may borrow from where sets are
    /// leased.
    pub(crate) fn for_file(
        space_dir: &Path,
        file: &'static str,
        max: usize,
        timeout: Duration,
    ) -> Self {
        Self::build(space_dir, max, timeout, LEASED, Some((file, list_for_file)))
    }

    /// Open a connection to the file at `path` with `open`, noting which file it opened where open
    /// files stay: the file at `path` both before and after the open. When the open created the
    /// file, which file the connection is to is not known, so the file now there is opened again
    /// the same way and that connection kept. A connection whose file cannot be read, or differs
    /// from the set's, leaves the set without an identity for good.
    pub(crate) fn connect<E>(
        &self,
        path: &Path,
        open: impl Fn() -> Result<Connection, E>,
    ) -> Result<Connection, E> {
        if !OPEN_FILES_STAY {
            return open();
        }
        let mut before = file_at(path);
        let mut conn = open()?;
        if before.is_none() {
            before = file_at(path);
            if before.is_some() {
                conn = open()?;
            }
        }
        let after = file_at(path);
        let seen = before.filter(|id| after == Some(*id));
        let mut file = self
            .inner
            .file
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *file = match (*file, seen) {
            (Identity::Unopened, Some(id)) => Identity::Is(id),
            (Identity::Is(known), Some(id)) if known == id => Identity::Is(known),
            _ => Identity::Unknown,
        };
        Ok(conn)
    }

    /// The file every connection of the set opened, when they all noted the same one.
    pub(crate) fn file(&self) -> Option<FileId> {
        self.inner.file_id()
    }
}

impl<T> Inner<T> {
    fn file_id(&self) -> Option<FileId> {
        match *self.file.lock().unwrap_or_else(PoisonError::into_inner) {
            Identity::Is(id) => Some(id),
            Identity::Unopened | Identity::Unknown => None,
        }
    }
}

/// The identity of the file `path` names, following links, where open files stay; `None`
/// elsewhere or when it cannot be read.
pub(crate) fn file_at(path: &Path) -> Option<FileId> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        // Every share mode, so the brief open stands in the way of no other open, rename or delete.
        let file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2 | 0x4)
            .open(path)
            .ok()?;
        umbel_windows::file_id::file_id_128(&file).ok()
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        None
    }
}

/// Whether `path` names the file `id`, which a connection held open: so the connection is to the
/// file at the path. Never where open files do not stay, or with no identity.
pub(crate) fn is_file_at(path: &Path, id: Option<FileId>) -> bool {
    OPEN_FILES_STAY && id.is_some() && file_at(path) == id
}

/// List `inner` as a lender for `file`, keyed once its space directory exists (it holds a lease).
fn list_for_file(inner: &Arc<Inner<Connection>>, file: &'static str) {
    let key = file_key(&inner.space_dir, file);
    let mut files = files();
    files.retain(|_, list| {
        list.retain(|set| set.strong_count() > 0);
        !list.is_empty()
    });
    files.entry(key).or_default().push(Arc::downgrade(inner));
}

/// Keep `item` in `inner`'s set (see [`Idle::put`]).
fn put<T: Send + 'static>(inner: &Arc<Inner<T>>, item: T) {
    let kept = if inner.leased {
        put_leased(inner, item)
    } else {
        let mut state = inner.lock();
        if state.items.len() < inner.max {
            state.items.push(item);
            None
        } else {
            Some(item)
        }
    };
    // Closed outside the lock: closing the last connection checkpoints the database.
    drop(kept);
}

/// [`put`] under a lease: answers the item when it is not kept.
fn put_leased<T: Send + 'static>(inner: &Arc<Inner<T>>, item: T) -> Option<T> {
    let Some(reaper) = reaper() else {
        return Some(item);
    };
    let mut state = inner.lock();
    if state.items.len() >= inner.max {
        return Some(item);
    }
    let leased_now = state.lease.is_none();
    if leased_now {
        match crate::move_state::try_lock_handle_shared(&inner.space_dir) {
            Ok(Some(lease)) => state.lease = Some(lease),
            Ok(None) | Err(_) => return Some(item),
        }
    }
    state.items.push(item);
    state.last_used = Instant::now();
    drop(state);
    // A set that already held its lease has a deadline the thread waits for; a later use only
    // moves it on, which the thread finds when it wakes.
    if leased_now {
        register(inner, reaper);
        reaper.wake();
    }
    None
}

fn register<T: Send + 'static>(inner: &Arc<Inner<T>>, reaper: &Reaper) {
    let mut registered = inner
        .registered
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if *registered {
        return;
    }
    let key = crate::move_state::space_handle_key(&inner.space_dir);
    let weak = Arc::downgrade(inner) as Weak<dyn Lapse>;
    reaper.add(key, weak);
    if let Some((file, list)) = inner.lends {
        list(inner, file);
    }
    *registered = true;
}

/// The connection sets of each database file that hold a lease ([`Idle::for_file`]).
type Files = HashMap<PathBuf, Vec<Weak<Inner<Connection>>>>;

fn files() -> MutexGuard<'static, Files> {
    static FILES: OnceLock<Mutex<Files>> = OnceLock::new();
    FILES
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn file_key(space_dir: &Path, file: &str) -> PathBuf {
    crate::move_state::space_handle_key(space_dir)
        .join(crate::STORE_DIR)
        .join(file)
}

/// Run `read` on one of this process's idle connections to `file` under `space_dir` whose busy
/// timeout is `timeout` and whose set opened the file now at that path ([`is_file_at`]), lent
/// where sets are leased and given back to its set afterwards; `read` is answered back, unrun,
/// when none is idle.
pub(crate) fn with_idle_connection<R, F>(
    space_dir: &Path,
    file: &str,
    timeout: Duration,
    read: F,
) -> Result<R, F>
where
    F: FnOnce(&Connection) -> R,
{
    if !LEASED {
        return Err(read);
    }
    let key = file_key(space_dir, file);
    let sets: Vec<Arc<Inner<Connection>>> = match files().get(&key) {
        Some(list) => list
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|set| set.timeout == timeout)
            .collect(),
        None => return Err(read),
    };
    if sets.is_empty() {
        return Err(read);
    }
    let path = space_dir.join(crate::STORE_DIR).join(file);
    let at_path = file_at(&path);
    let Some((set, conn)) = sets.into_iter().find_map(|set| {
        if at_path.is_none() || set.file_id() != at_path {
            return None;
        }
        let conn = set.lock().items.pop();
        conn.map(|conn| (set, conn))
    }) else {
        return Err(read);
    };
    let answer = read(&conn);
    put(&set, conn);
    Ok(answer)
}

impl<T: Send + 'static> Drop for Idle<T> {
    fn drop(&mut self) {
        self.inner.clear();
    }
}

impl<T> Inner<T> {
    fn lock(&self) -> MutexGuard<'_, State<T>> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn clear(&self) {
        self.clear_if(|_| true);
    }

    /// Close the set if `due` says so of its state, under `closing`: the connections are closed
    /// before the lease is given back, so a step that then takes `handle.lock` finds none of them
    /// open. Answers whether it closed the set.
    fn clear_if(&self, due: impl FnOnce(&State<T>) -> bool) -> bool {
        let _closing = self.closing.lock().unwrap_or_else(PoisonError::into_inner);
        let (items, lease) = {
            let mut state = self.lock();
            if !due(&state) {
                return false;
            }
            (std::mem::take(&mut state.items), state.lease.take())
        };
        drop(items);
        drop(lease);
        true
    }
}

/// A set the background thread closes once it has been idle long enough.
trait Lapse: Send + Sync {
    /// Close the set if it has been idle long enough at `now`; otherwise answer when it will be.
    fn lapse(&self, now: Instant) -> Option<Instant>;
    /// Close the set now.
    fn close(&self);
}

impl<T: Send> Lapse for Inner<T> {
    fn lapse(&self, now: Instant) -> Option<Instant> {
        let mut next = None;
        // Checked and taken in one critical section, so a connection put back meanwhile, which
        // moves the deadline, is not closed with the rest.
        self.clear_if(|state| {
            if state.items.is_empty() && state.lease.is_none() {
                return false;
            }
            let due = state.last_used + self.idle_for;
            if now >= due {
                true
            } else {
                next = Some(due);
                false
            }
        });
        next
    }

    fn close(&self) {
        self.clear();
    }
}

/// Close this process's idle connections under `space_dir` and give their leases back, before a
/// step deletes its files.
pub(crate) fn close_space(space_dir: &Path) {
    let Some(reaper) = REAPER.get() else {
        return;
    };
    let key = crate::move_state::space_handle_key(space_dir);
    for set in reaper.sets_of(&key) {
        set.close();
    }
}

/// The registered sets, and the thread that closes them once idle.
struct Reaper {
    sets: Mutex<Sets>,
    changed: Condvar,
}

#[derive(Default)]
struct Sets {
    by_space: HashMap<PathBuf, Vec<Weak<dyn Lapse>>>,
    /// Bumped on every put, so the thread, about to wait, knows a set changed since it looked.
    wakes: u64,
}

static REAPER: OnceLock<Reaper> = OnceLock::new();
static REAPER_RUNS: OnceLock<bool> = OnceLock::new();

/// The reaper, once its thread runs; `None` if the thread could not be started, and then no set
/// keeps a leased item.
fn reaper() -> Option<&'static Reaper> {
    let reaper = REAPER.get_or_init(|| Reaper {
        sets: Mutex::new(Sets::default()),
        changed: Condvar::new(),
    });
    let runs = *REAPER_RUNS.get_or_init(|| {
        std::thread::Builder::new()
            .name("umbel-store-idle".to_owned())
            .spawn(move || reaper.run())
            .is_ok()
    });
    runs.then_some(reaper)
}

impl Reaper {
    fn lock(&self) -> MutexGuard<'_, Sets> {
        self.sets.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn add(&self, key: PathBuf, set: Weak<dyn Lapse>) {
        let mut sets = self.lock();
        sets.by_space.retain(|_, list| {
            list.retain(|set| set.strong_count() > 0);
            !list.is_empty()
        });
        sets.by_space.entry(key).or_default().push(set);
    }

    fn wake(&self) {
        let mut sets = self.lock();
        sets.wakes = sets.wakes.wrapping_add(1);
        self.changed.notify_all();
    }

    fn sets_of(&self, key: &Path) -> Vec<Arc<dyn Lapse>> {
        self.lock()
            .by_space
            .get(key)
            .map(|list| list.iter().filter_map(Weak::upgrade).collect())
            .unwrap_or_default()
    }

    fn run(&self) {
        loop {
            let (seen, all) = {
                let sets = self.lock();
                let all: Vec<Arc<dyn Lapse>> = sets
                    .by_space
                    .values()
                    .flatten()
                    .filter_map(Weak::upgrade)
                    .collect();
                (sets.wakes, all)
            };
            let now = Instant::now();
            let next = all.iter().filter_map(|set| set.lapse(now)).min();
            // A set dropped elsewhere meanwhile is closed here, outside the lock.
            drop(all);
            let sets = self.lock();
            let sets = match next {
                Some(due) => {
                    let wait = due.saturating_duration_since(Instant::now());
                    self.changed
                        .wait_timeout_while(sets, wait, |sets| sets.wakes == seen)
                        .unwrap_or_else(PoisonError::into_inner)
                        .0
                }
                None => self
                    .changed
                    .wait_while(sets, |sets| sets.wakes == seen)
                    .unwrap_or_else(PoisonError::into_inner),
            };
            drop(sets);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs::{File, OpenOptions, TryLockError};

    use super::*;

    /// `handle.lock` taken exclusively as another process would, waiting up to `timeout`.
    fn exclusive_elsewhere(space_dir: &Path, timeout: Duration) -> Option<File> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(space_dir.join(crate::move_state::HANDLE_LOCK_FILE))
            .unwrap();
        let deadline = Instant::now() + timeout;
        loop {
            match file.try_lock() {
                Ok(()) => return Some(file),
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(TryLockError::WouldBlock) => return None,
                Err(TryLockError::Error(error)) => panic!("{error}"),
            }
        }
    }

    fn leased<T: Send + 'static>(idle: &Idle<T>) -> bool {
        idle.inner.lock().lease.is_some()
    }

    fn kept<T: Send + 'static>(idle: &Idle<T>) -> usize {
        idle.inner.lock().items.len()
    }

    #[test]
    fn a_leased_set_holds_handle_lock_shared_until_it_lapses() {
        let dir = tempfile::tempdir().unwrap();
        let idle = Idle::<u32>::with_lease(dir.path(), 2, Duration::from_secs(4), true);
        idle.put(1);
        assert!(leased(&idle));
        assert!(exclusive_elsewhere(dir.path(), Duration::from_millis(20)).is_none());
        // Idle for 500 ms, the set is closed by the thread, and a step that waits for the lock
        // within its 4 s gets it.
        let lock = exclusive_elsewhere(dir.path(), Duration::from_secs(4)).unwrap();
        assert_eq!(kept(&idle), 0);
        assert!(!leased(&idle));
        // Under that lock, an item put back is closed, not kept.
        idle.put(2);
        assert_eq!(kept(&idle), 0);
        drop(lock);
        idle.put(3);
        assert_eq!(kept(&idle), 1);
        assert!(leased(&idle));
    }

    #[test]
    fn a_set_in_use_keeps_its_lease_and_a_full_set_closes_what_is_put_back() {
        let dir = tempfile::tempdir().unwrap();
        let idle = Idle::<u32>::with_lease(dir.path(), 2, Duration::from_secs(4), true);
        for round in 0..6 {
            idle.put(round);
            idle.put(round + 100);
            idle.put(round + 200);
            assert_eq!(kept(&idle), 2);
            // Used again well inside its 500 ms, the set keeps its lease the whole time.
            std::thread::sleep(Duration::from_millis(20));
            assert!(leased(&idle));
            assert!(exclusive_elsewhere(dir.path(), Duration::ZERO).is_none());
            assert!(idle.take().is_some());
            assert!(idle.take().is_some());
        }
    }

    #[test]
    fn this_process_closes_its_own_sets_before_it_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let idle = Idle::<u32>::with_lease(dir.path(), 2, Duration::from_secs(60), true);
        idle.put(1);
        assert!(leased(&idle));
        let lock = crate::move_state::lock_handle_exclusive(dir.path(), Duration::from_millis(50))
            .unwrap();
        assert_eq!(kept(&idle), 0);
        assert!(!leased(&idle));
        drop(lock);
        idle.put(2);
        crate::move_state::close_space_handles(dir.path());
        assert_eq!(kept(&idle), 0);
        assert!(!leased(&idle));
    }

    #[test]
    fn an_open_database_stays_at_its_path_only_where_open_files_stay() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite3");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (x)")
            .unwrap();
        let other = dir.path().join("other");
        std::fs::write(&other, b"another file").unwrap();
        assert_eq!(std::fs::rename(&other, &path).is_err(), OPEN_FILES_STAY);
        assert_eq!(std::fs::remove_file(&path).is_err(), OPEN_FILES_STAY);
    }

    #[test]
    fn a_read_by_path_borrows_an_idle_connection_where_open_files_stay() {
        use crate::move_state::{META_STORE_ID, read_db_meta_unlocked, read_store_id};
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join(crate::STORE_DIR);
        std::fs::create_dir_all(&store).unwrap();
        let path = store.join(crate::DATABASE_FILE);
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(dir.path(), crate::DATABASE_FILE, 2, timeout);
        let conn = idle.connect(&path, || Connection::open(&path)).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)",
        )
        .unwrap();
        conn.execute("INSERT INTO meta VALUES (?1, 'first')", [META_STORE_ID])
            .unwrap();
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        assert_eq!(
            with_idle_connection(dir.path(), crate::DATABASE_FILE, timeout, lent).ok(),
            OPEN_FILES_STAY.then(|| Some("first".to_owned()))
        );
        assert_eq!(kept(&idle), 1);
        // Another connection commits a new id, and the read by path sees it.
        let writer = Connection::open(&path).unwrap();
        writer
            .execute(
                "UPDATE meta SET value = 'second' WHERE key = ?1",
                [META_STORE_ID],
            )
            .unwrap();
        drop(writer);
        let read = read_db_meta_unlocked(dir.path(), crate::DATABASE_FILE, timeout, read_store_id);
        assert_eq!(read.unwrap(), Some(Some("second".to_owned())));
        assert_eq!(kept(&idle), 1);
        // Lent only for its own file, to a read that waits as long, while the set lives.
        assert!(with_idle_connection(dir.path(), crate::MEMORY_FILE, timeout, lent).is_err());
        assert!(with_idle_connection(dir.path(), crate::DATABASE_FILE, timeout * 2, lent).is_err());
        drop(idle);
        assert!(with_idle_connection(dir.path(), crate::DATABASE_FILE, timeout, lent).is_err());
    }

    /// A database at `space/store/store.sqlite3` whose `meta.store_id` is `id`.
    fn database(space: &Path, id: &str) -> PathBuf {
        let store = space.join(crate::STORE_DIR);
        std::fs::create_dir_all(&store).unwrap();
        let path = store.join(crate::DATABASE_FILE);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
            .unwrap();
        conn.execute(
            "INSERT INTO meta VALUES (?1, ?2)",
            [crate::move_state::META_STORE_ID, id],
        )
        .unwrap();
        path
    }

    #[test]
    fn a_set_is_to_the_file_at_its_path_only_while_the_path_names_the_file_it_opened() {
        use crate::move_state::read_store_id;
        let root = tempfile::tempdir().unwrap();
        let (first, second) = (root.path().join("first"), root.path().join("second"));
        database(&first, "first");
        database(&second, "second");
        // The space is reached through a link above it, which can be pointed elsewhere while its
        // file stays open; where no link can be made here, the space is the first directly.
        let space = root.path().join("space");
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_dir(&first, &space);
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&first, &space);
        let linked = made.is_ok();
        let space = if linked { space } else { first.clone() };
        let path = space.join(crate::STORE_DIR).join(crate::DATABASE_FILE);
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, timeout);
        assert_eq!(idle.file(), None);
        let conn = idle.connect(&path, || Connection::open(&path)).unwrap();
        assert_eq!(idle.file().is_some(), OPEN_FILES_STAY);
        assert_eq!(is_file_at(&path, idle.file()), OPEN_FILES_STAY);
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        let borrowed = with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).ok();
        assert_eq!(borrowed, OPEN_FILES_STAY.then(|| Some("first".to_owned())));
        if linked {
            // Pointed at the second store while the set holds the first open: the path names
            // another file, so the set's connections are not to it and none is lent.
            #[cfg(windows)]
            std::fs::remove_dir(&space).unwrap();
            #[cfg(unix)]
            std::fs::remove_file(&space).unwrap();
            #[cfg(windows)]
            std::os::windows::fs::symlink_dir(&second, &space).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&second, &space).unwrap();
            assert!(!is_file_at(&path, idle.file()));
            assert!(with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).is_err());
            // A connection to the second file leaves the set without an identity for good.
            drop(idle.connect(&path, || Connection::open(&path)).unwrap());
            assert_eq!(idle.file(), None);
            assert!(!is_file_at(&path, idle.file()));
        }
    }

    #[test]
    fn a_set_notes_the_file_its_first_connection_created() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::MEMORY_FILE);
        let idle = Idle::for_file(dir.path(), crate::MEMORY_FILE, 2, Duration::from_secs(4));
        let conn = idle.connect(&path, || Connection::open(&path)).unwrap();
        conn.execute_batch("CREATE TABLE t (x)").unwrap();
        assert_eq!(is_file_at(&path, idle.file()), OPEN_FILES_STAY);
        assert!(!is_file_at(&dir.path().join("elsewhere"), idle.file()));
    }

    #[test]
    fn an_unleased_set_keeps_items_without_a_lock_or_a_timer() {
        let dir = tempfile::tempdir().unwrap();
        let idle = Idle::<u32>::with_lease(dir.path(), 1, Duration::from_millis(40), false);
        idle.put(1);
        idle.put(2);
        assert!(!leased(&idle));
        assert!(exclusive_elsewhere(dir.path(), Duration::from_millis(10)).is_some());
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(idle.take(), Some(1));
    }
}
