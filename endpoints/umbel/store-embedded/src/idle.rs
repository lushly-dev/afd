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
//!   have lapsed and closed their connections (including any SQLite WAL checkpoint on last close).
//!   That normally finishes inside its lock timeout when the processes share
//!   `store.lock_timeout_ms`, as processes on one workspace do, though heavy I/O or scheduling
//!   load can still push closing past the wait and answer retryable `Busy`; a step whose timeout
//!   is under [`IDLE_FOR`] can likewise find another process's set still held, and answers `Busy`,
//!   as it does for a live snapshot.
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
//! Kept connections also save opening one to check which file a path names. The move gate and the
//! host's identity probe read a database's `meta` by its path on every operation, because a
//! connection can outlive its file's name: a link on the path can be pointed elsewhere, and outside
//! Windows the file itself can be renamed, unlinked or replaced while it is open. So a set notes
//! the identity of the file each of its connections opened ([`Idle::connect`]): the volume and the
//! 128-bit file id on Windows, the device and inode elsewhere ([`FILE_IDS`]). It is read from the
//! connection's own handle, never from the path ([`crate::opened_file`], #4684): reads of the path
//! before and after the open would both name the original file when another was swapped in for the
//! open and back out after it. On Windows the handle is `SQLITE_FCNTL_WIN32_GET_HANDLE`'s, on Unix
//! the descriptor `SQLITE_FCNTL_FILESTAT` describes (compiled in by the repository's
//! `.cargo/config.toml`). A connection whose file cannot be read so leaves its set without an
//! identity, and reads open the file by path. No other file can have the identity of a file a
//! connection still holds open, as an inode is not freed while it is open, so while the path names
//! that identity ([`is_file_at`]) a connection the set holds is to the file at the path. Then the
//! gate takes the operation's own connection as the file at the path, and a read by path
//! ([`crate::move_state::read_db_meta_unlocked`]) borrows one of this process's idle connections to
//! that file ([`with_idle_connection`]) before it opens one; on Windows only since #4520,
//! everywhere since #4534. While a connection holds a file open, a file renamed, unlinked or
//! replaced at the path has another identity there, so the read opens the file by path as before.
//! Once a set's last connection closes, its file's inode number can be given to a new file at the
//! path, but a connection the set keeps after that noted the new file when it opened it; the
//! identity is never trusted without a connection held open.
//!
//! The inode argument needs a local filesystem, where this kernel alone frees inodes and every
//! live file has its own number. A space on a network or shared filesystem (NFS, SMB, `cifs`
//! with `noserverino`) or on a FUSE filesystem that makes up inode numbers is not supported: the
//! store runs SQLite in WAL mode, which SQLite does not support on a network filesystem either.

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

/// Whether a file's identity can be read ([`file_at`]), so a set notes the file its connections
/// opened and a read by path may borrow one: on Windows and on Unix.
pub(crate) const FILE_IDS: bool = cfg!(any(windows, unix));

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
    /// for it once it keeps a connection ([`Idle::for_file`]).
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

/// A file's identity: on Windows its volume's serial number and its 128-bit id on that volume, on
/// Unix its device and inode.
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
    /// timeout of `timeout`, which a read of its `meta` by path may borrow from where a file's
    /// identity can be read ([`FILE_IDS`]).
    pub(crate) fn for_file(
        space_dir: &Path,
        file: &'static str,
        max: usize,
        timeout: Duration,
    ) -> Self {
        Self::build(space_dir, max, timeout, LEASED, Some((file, list_for_file)))
    }

    /// Open a connection with `open`, noting which file it opened where a file's identity can be
    /// read ([`FILE_IDS`]): read from the connection's own handle, never from a path
    /// ([`crate::opened_file`]). A connection whose file cannot be read that way, or differs from
    /// the set's, leaves the set without an identity for good.
    pub(crate) fn connect<E>(
        &self,
        open: impl FnOnce() -> Result<Connection, E>,
    ) -> Result<Connection, E> {
        if !FILE_IDS {
            return open();
        }
        let conn = open()?;
        let seen = crate::opened_file::handle_id(&conn);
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

/// The identity of the file `path` names, following links, where it can be read ([`FILE_IDS`]);
/// `None` elsewhere or when it cannot be read.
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
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        let meta = std::fs::metadata(path).ok()?;
        Some((meta.dev(), u128::from(meta.ino())))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        None
    }
}

/// Whether `path` names the file `id`, which a connection held open: so the connection is to the
/// file at the path, as no other file can have the identity of one held open. Never where a file's
/// identity cannot be read, or with no identity.
pub(crate) fn is_file_at(path: &Path, id: Option<FileId>) -> bool {
    FILE_IDS && id.is_some() && file_at(path) == id
}

/// List `inner` as a lender for `file`, keyed once its space directory exists (it keeps a
/// connection to a file in it).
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
            drop(state);
            list_unleased(inner);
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

/// List an unleased set that lends ([`Idle::for_file`]) for reads by path, once: it has no lease
/// to give back, so the background thread never takes it.
fn list_unleased<T: Send + 'static>(inner: &Arc<Inner<T>>) {
    let Some((file, list)) = inner.lends else {
        return;
    };
    let mut registered = inner
        .registered
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if !*registered {
        list(inner, file);
        *registered = true;
    }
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

/// The connection sets of each database file that have kept a connection ([`Idle::for_file`]).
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
/// where a file's identity can be read and given back to its set afterwards; `read` is answered
/// back, unrun, when none is idle.
pub(crate) fn with_idle_connection<R, F>(
    space_dir: &Path,
    file: &str,
    timeout: Duration,
    read: F,
) -> Result<R, F>
where
    F: FnOnce(&Connection) -> R,
{
    if !FILE_IDS {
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
        let conn = set.lock().items.pop()?;
        // Read again once a connection is taken: one opened to another file is put back only
        // after its open marked the set without an identity (`Idle::connect`), so a set still
        // naming the file at the path holds only connections to it.
        if set.file_id() != at_path {
            put(&set, conn);
            return None;
        }
        Some((set, conn))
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
            let next = lapse_pass(&all, Instant::now);
            // A set dropped elsewhere meanwhile is closed here, outside the lock.
            drop(all);
            if next.is_some_and(|due| due <= Instant::now()) {
                continue;
            }
            let sets = self.lock();
            let sets = match next {
                Some(due) => {
                    let wait = due.saturating_duration_since(Instant::now());
                    if wait.is_zero() {
                        sets
                    } else {
                        self.changed
                            .wait_timeout_while(sets, wait, |sets| sets.wakes == seen)
                            .unwrap_or_else(PoisonError::into_inner)
                            .0
                    }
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

/// Check each set against a fresh clock reading so time spent closing an earlier set (such as a
/// SQLite WAL checkpoint on last close) is visible to sets after it in the same pass (#5196).
fn lapse_pass(sets: &[Arc<dyn Lapse>], mut now: impl FnMut() -> Instant) -> Option<Instant> {
    sets.iter().filter_map(|set| set.lapse(now())).min()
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

    /// A set that lapses only when the test says so, whatever the host's load (#4838).
    fn lapsing_on_call(space_dir: &Path) -> Idle<u32> {
        let mut idle = Idle::<u32>::with_lease(space_dir, 2, Duration::from_secs(4), true);
        Arc::get_mut(&mut idle.inner).unwrap().idle_for = Duration::from_secs(3600);
        idle
    }

    /// A set of connections to the space's database that keeps an idle one however slow the host is:
    /// where sets are leased ([`LEASED`]), the default closes it after [`IDLE_FOR`] (#5768).
    fn lending_without_lapsing(space_dir: &Path, timeout: Duration) -> Idle<Connection> {
        let mut idle = Idle::for_file(space_dir, crate::DATABASE_FILE, 2, timeout);
        Arc::get_mut(&mut idle.inner).unwrap().idle_for = Duration::from_secs(3600);
        idle
    }

    /// Lapse `idle` now, as the background thread does once it has been idle long enough.
    fn lapse_now<T: Send + 'static>(idle: &Idle<T>) {
        let later = Instant::now() + idle.inner.idle_for;
        assert!(idle.inner.lapse(later).is_none(), "the set lapses");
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
        let idle = lapsing_on_call(dir.path());
        idle.put(1);
        assert!(leased(&idle));
        assert!(exclusive_elsewhere(dir.path(), Duration::from_millis(20)).is_none());
        // Once idle long enough, the set is closed, and a step that waits for the lock gets it.
        lapse_now(&idle);
        let lock = exclusive_elsewhere(dir.path(), Duration::ZERO).unwrap();
        assert_eq!(kept(&idle), 0);
        assert!(!leased(&idle));
        // Under that lock, an item put back is closed, not kept.
        idle.put(2);
        assert_eq!(kept(&idle), 0);
        // Unlocked before it is closed: a child another test forks shares the file until it
        // execs, and closing alone would leave the lock held for that window (#4767).
        lock.unlock().unwrap();
        drop(lock);
        idle.put(3);
        assert_eq!(kept(&idle), 1);
        assert!(leased(&idle));
    }

    #[test]
    fn a_set_in_use_keeps_its_lease_and_a_full_set_closes_what_is_put_back() {
        let dir = tempfile::tempdir().unwrap();
        let idle = lapsing_on_call(dir.path());
        let mut prior_due = None;
        for round in 0..6 {
            idle.put(round);
            idle.put(round + 100);
            idle.put(round + 200);
            assert_eq!(kept(&idle), 2);
            // Each put moves the deadline on, so the previous round's deadline does not lapse
            // the set, and a check before the current deadline keeps the lease (#4855).
            let check_at = prior_due.unwrap_or_else(Instant::now);
            let due = idle
                .inner
                .lapse(check_at)
                .expect("a set in use moves its deadline on and keeps its lease");
            assert!(leased(&idle));
            assert!(exclusive_elsewhere(dir.path(), Duration::ZERO).is_none());
            assert!(idle.take().is_some());
            assert!(idle.take().is_some());
            // Wait for the monotonic clock to advance so the next put's `last_used` is strictly
            // later, whatever the clock's resolution.
            let used = idle.inner.lock().last_used;
            while Instant::now() <= used {
                std::thread::yield_now();
            }
            prior_due = Some(due);
        }
    }

    #[test]
    fn this_process_closes_its_own_sets_before_it_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let idle = lapsing_on_call(dir.path());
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

    /// Closing one set (such as a SQLite WAL checkpoint on last close) can advance the clock past
    /// another set's deadline: `lapse_pass` reads the clock per set so later sets already due
    /// lapse in the same pass rather than waiting for another round (#5196).
    #[test]
    fn a_slow_close_in_one_set_does_not_defer_another_set_already_due() {
        struct AdvanceOnDrop {
            clock: Arc<Mutex<Instant>>,
            by: Duration,
        }
        impl Drop for AdvanceOnDrop {
            fn drop(&mut self) {
                *self.clock.lock().unwrap() += self.by;
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let make_set = |idle_for: Duration| {
            let mut idle =
                Idle::<AdvanceOnDrop>::with_lease(dir.path(), 1, Duration::from_secs(4), true);
            Arc::get_mut(&mut idle.inner).unwrap().idle_for = idle_for;
            idle
        };

        let base = Instant::now();
        let first_idle = Duration::from_secs(3600);
        let second_idle = first_idle + Duration::from_millis(50);
        let start = base + first_idle + Duration::from_millis(10);
        let clock = Arc::new(Mutex::new(start));

        let first = make_set(first_idle);
        let second = make_set(second_idle);
        first.put(AdvanceOnDrop {
            clock: Arc::clone(&clock),
            by: Duration::from_millis(200),
        });
        second.put(AdvanceOnDrop {
            clock: Arc::clone(&clock),
            by: Duration::ZERO,
        });
        first.inner.lock().last_used = base;
        second.inner.lock().last_used = base;
        let sets: Vec<Arc<dyn Lapse>> = vec![
            Arc::clone(&first.inner) as Arc<dyn Lapse>,
            Arc::clone(&second.inner) as Arc<dyn Lapse>,
        ];
        let next = lapse_pass(&sets, || *clock.lock().unwrap());
        assert_eq!(next, None, "second set lapsed in the same pass");
        assert!(!leased(&first));
        assert!(!leased(&second));
        let lock = exclusive_elsewhere(dir.path(), Duration::ZERO).unwrap();
        lock.unlock().unwrap();
        drop(lock);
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
    fn a_read_by_path_borrows_an_idle_connection_where_file_ids_can_be_read() {
        use crate::move_state::{META_STORE_ID, read_db_meta_unlocked, read_store_id};
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join(crate::STORE_DIR);
        std::fs::create_dir_all(&store).unwrap();
        let path = store.join(crate::DATABASE_FILE);
        let timeout = Duration::from_secs(4);
        let idle = lending_without_lapsing(dir.path(), timeout);
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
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
            FILE_IDS.then(|| Some("first".to_owned()))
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
        let idle = lending_without_lapsing(&space, timeout);
        assert_eq!(idle.file(), None);
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
        assert_eq!(idle.file().is_some(), FILE_IDS);
        assert_eq!(is_file_at(&path, idle.file()), FILE_IDS);
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        let borrowed = with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).ok();
        assert_eq!(borrowed, FILE_IDS.then(|| Some("first".to_owned())));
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
            drop(idle.connect(|| Connection::open(&path)).unwrap());
            assert_eq!(idle.file(), None);
            assert!(!is_file_at(&path, idle.file()));
        }
    }

    /// A file swapped in at the path for the open and back out after it: reads of the path before
    /// and after the open both name the first store, but the connection holds the second, and the
    /// set notes the second, from the connection's own handle, so it lends nothing for the path
    /// (#4684). The swap is a link above the space, pointed at the second store for the open.
    #[test]
    fn a_file_swapped_in_for_the_open_and_back_out_is_the_one_the_set_notes() {
        use crate::move_state::{read_db_meta_unlocked, read_store_id};
        let root = tempfile::tempdir().unwrap();
        let (first, second) = (root.path().join("first"), root.path().join("second"));
        let first_db = database(&first, "first");
        let second_db = database(&second, "second");
        let space = root.path().join("space");
        let point = |at: &Path| {
            #[cfg(windows)]
            {
                let _ = std::fs::remove_dir(&space);
                std::os::windows::fs::symlink_dir(at, &space)
            }
            #[cfg(unix)]
            {
                let _ = std::fs::remove_file(&space);
                std::os::unix::fs::symlink(at, &space)
            }
        };
        if let Err(error) = point(&first) {
            // Windows makes a link only with the privilege to (ERROR_PRIVILEGE_NOT_HELD); any other
            // error, and any error elsewhere, is a failure.
            if cfg!(windows) && error.raw_os_error() == Some(1314) {
                return;
            }
            panic!("{error}");
        }
        let path = space.join(crate::STORE_DIR).join(crate::DATABASE_FILE);
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, timeout);
        let before = file_at(&path);
        let conn = idle
            .connect(|| {
                point(&second).unwrap();
                let conn = Connection::open(&path);
                point(&first).unwrap();
                conn
            })
            .unwrap();
        assert_eq!(
            file_at(&path),
            before,
            "the path names the first store again"
        );
        assert_eq!(
            read_store_id(&conn).ok().flatten().as_deref(),
            Some("second")
        );
        assert_eq!(idle.file(), file_at(&second_db));
        assert_ne!(idle.file(), file_at(&first_db));
        assert!(!is_file_at(&path, idle.file()));
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        assert!(with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).is_err());
        let read = read_db_meta_unlocked(&space, crate::DATABASE_FILE, timeout, read_store_id);
        assert_eq!(read.unwrap(), Some(Some("first".to_owned())));
    }

    /// SQLite reuses a descriptor it held back for the file rather than open one: in WAL mode a
    /// kept connection holds a lock on the file, so another connection to it that closes has its
    /// descriptor held back for the next open. The set notes the file from that descriptor and
    /// lends as before (#4684).
    #[cfg(unix)]
    #[test]
    fn a_connection_on_a_reused_descriptor_notes_its_file() {
        use crate::move_state::{read_db_meta_unlocked, read_store_id};
        let root = tempfile::tempdir().unwrap();
        let space = root.path().join("space");
        let path = database(&space, "first");
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, timeout);
        let kept = idle.connect(|| Connection::open(&path)).unwrap();
        kept.execute_batch("PRAGMA journal_mode = WAL").unwrap();
        // Read once in WAL mode: from then on the connection holds the file's shared lock.
        assert_eq!(
            read_store_id(&kept).ok().flatten().as_deref(),
            Some("first")
        );
        let closed = Connection::open(&path).unwrap();
        assert_eq!(
            read_store_id(&closed).ok().flatten().as_deref(),
            Some("first")
        );
        drop(closed);
        // SQLite lists the descriptor it held back with the file's other connections.
        let described = crate::opened_file::filestat(&kept).unwrap();
        let held = described
            .split_once(r#""unusedFd":[{"fd":"#)
            .and_then(|(_, rest)| rest.split(',').next()?.parse::<i32>().ok())
            .expect(&described);
        let reused = idle.connect(|| Connection::open(&path)).unwrap();
        assert_eq!(crate::opened_file::descriptor(&reused), Some(held));
        assert_eq!(
            read_store_id(&reused).ok().flatten().as_deref(),
            Some("first")
        );
        assert_eq!(idle.file(), file_at(&path));
        assert!(idle.file().is_some());
        idle.put(kept);
        idle.put(reused);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        assert_eq!(
            with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).ok(),
            Some(Some("first".to_owned()))
        );
        let read = read_db_meta_unlocked(&space, crate::DATABASE_FILE, timeout, read_store_id);
        assert_eq!(read.unwrap(), Some(Some("first".to_owned())));
    }

    /// The variable that makes [`the_file_s_exclusive_lock_in_a_child`] run, naming the database.
    #[cfg(unix)]
    const LOCK_CHILD: &str = "UMBEL_IDLE_LOCK_CHILD";

    /// Reading a connection's file leaves the process's locks on it as they were: closing any
    /// descriptor of the file, even a duplicate, would release every POSIX lock this process holds
    /// on it, and another process could then write under a reader here (#4684). A connection here
    /// holds the file's shared lock while the set opens another, and a child process then cannot
    /// take the exclusive lock.
    #[cfg(unix)]
    #[test]
    fn noting_a_connection_s_file_keeps_this_process_s_locks_on_it() {
        use crate::move_state::read_store_id;
        let root = tempfile::tempdir().unwrap();
        let space = root.path().join("space");
        let path = database(&space, "first");
        let reader = Connection::open(&path).unwrap();
        reader.execute_batch("BEGIN").unwrap();
        assert_eq!(
            read_store_id(&reader).ok().flatten().as_deref(),
            Some("first")
        );
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, Duration::from_secs(4));
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
        assert!(idle.file().is_some());
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "idle::tests::the_file_s_exclusive_lock_in_a_child",
                "--nocapture",
            ])
            .env(LOCK_CHILD, &path)
            .stderr(std::process::Stdio::null())
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "{said}");
        assert!(said.contains("UMBEL-LOCK busy"), "{said}");
        drop(conn);
        reader.execute_batch("COMMIT").unwrap();
    }

    /// The child of [`noting_a_connection_s_file_keeps_this_process_s_locks_on_it`]: tries the
    /// exclusive lock on the database it is given, without waiting, and says whether it was
    /// busy. Without the variable it does nothing.
    #[cfg(unix)]
    #[test]
    fn the_file_s_exclusive_lock_in_a_child() {
        let Some(path) = std::env::var_os(LOCK_CHILD) else {
            return;
        };
        let conn = Connection::open(path).unwrap();
        crate::busy::set_busy_timeout(&conn, Duration::ZERO).unwrap();
        match conn.execute_batch("BEGIN EXCLUSIVE") {
            Err(rusqlite::Error::SqliteFailure(e, _))
                if e.code == rusqlite::ErrorCode::DatabaseBusy =>
            {
                println!("UMBEL-LOCK busy");
            }
            Ok(()) => println!("UMBEL-LOCK taken"),
            Err(error) => println!("UMBEL-LOCK {error}"),
        }
    }

    /// Where an open file can be renamed, another database renamed onto the path for the open and
    /// back away after it: the set notes the file the connection holds, which the path no longer
    /// names, so it lends nothing for the path (#4684).
    #[cfg(unix)]
    #[test]
    fn a_file_renamed_onto_the_path_for_the_open_and_away_after_is_the_one_the_set_notes() {
        use crate::move_state::{read_db_meta_unlocked, read_store_id};
        let root = tempfile::tempdir().unwrap();
        let space = root.path().join("space");
        let path = database(&space, "first");
        let second = database(&root.path().join("other"), "second");
        let aside = root.path().join("aside.sqlite3");
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, timeout);
        let conn = idle
            .connect(|| {
                std::fs::rename(&path, &aside).unwrap();
                std::fs::rename(&second, &path).unwrap();
                let conn = Connection::open(&path);
                std::fs::rename(&path, &second).unwrap();
                std::fs::rename(&aside, &path).unwrap();
                conn
            })
            .unwrap();
        assert_eq!(
            read_store_id(&conn).ok().flatten().as_deref(),
            Some("second")
        );
        assert_eq!(idle.file(), file_at(&second));
        assert!(!is_file_at(&path, idle.file()));
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        assert!(with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).is_err());
        let read = read_db_meta_unlocked(&space, crate::DATABASE_FILE, timeout, read_store_id);
        assert_eq!(read.unwrap(), Some(Some("first".to_owned())));
    }

    #[test]
    fn a_set_notes_the_file_its_first_connection_created() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::MEMORY_FILE);
        let idle = Idle::for_file(dir.path(), crate::MEMORY_FILE, 2, Duration::from_secs(4));
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
        conn.execute_batch("CREATE TABLE t (x)").unwrap();
        assert_eq!(is_file_at(&path, idle.file()), FILE_IDS);
        assert!(!is_file_at(&dir.path().join("elsewhere"), idle.file()));
    }

    /// Where an open file can be renamed or deleted, the set holds one open while the path comes to
    /// name another: its connections are no longer to the file at the path, none is lent, and a
    /// read by path opens the file now there (#4534).
    #[cfg(unix)]
    #[test]
    fn a_file_replaced_or_deleted_at_its_path_is_not_read_through_a_kept_connection() {
        use crate::move_state::{read_db_meta_unlocked, read_store_id};
        let root = tempfile::tempdir().unwrap();
        let space = root.path().join("space");
        let path = database(&space, "first");
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, timeout);
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        let read = || read_db_meta_unlocked(&space, crate::DATABASE_FILE, timeout, read_store_id);
        assert!(is_file_at(&path, idle.file()));
        assert_eq!(read().unwrap(), Some(Some("first".to_owned())));
        // Renamed away, and another database put at the path, while the set holds the first open.
        let other = root.path().join("other");
        let replacement = database(&other, "second");
        std::fs::rename(&path, root.path().join("moved.sqlite3")).unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        assert!(!is_file_at(&path, idle.file()));
        assert!(with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).is_err());
        assert_eq!(read().unwrap(), Some(Some("second".to_owned())));
        // Deleted: no file at the path, so none is lent and the read finds none.
        std::fs::remove_file(&path).unwrap();
        assert!(!is_file_at(&path, idle.file()));
        assert!(with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).is_err());
        assert_eq!(read().unwrap(), None);
        // Put back where it was, the first file is the one the set holds open: lent again.
        std::fs::rename(root.path().join("moved.sqlite3"), &path).unwrap();
        assert!(is_file_at(&path, idle.file()));
        assert_eq!(
            with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).ok(),
            Some(Some("first".to_owned()))
        );
    }

    /// A kept connection reads `meta` another connection committed to the WAL and not yet to the
    /// file; and once the set has closed its connections, a new database at the path, which may
    /// get the old inode number, is read as itself (#4534).
    #[cfg(unix)]
    #[test]
    fn a_kept_connection_reads_the_wal_and_a_file_made_after_the_set_closed_is_read_as_itself() {
        use crate::move_state::{META_STORE_ID, read_db_meta_unlocked, read_store_id};
        let root = tempfile::tempdir().unwrap();
        let space = root.path().join("space");
        let path = database(&space, "first");
        let timeout = Duration::from_secs(4);
        let idle = Idle::for_file(&space, crate::DATABASE_FILE, 2, timeout);
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL").unwrap();
        idle.put(conn);
        let lent = |conn: &Connection| read_store_id(conn).ok().flatten();
        let read = || read_db_meta_unlocked(&space, crate::DATABASE_FILE, timeout, read_store_id);
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch("PRAGMA wal_autocheckpoint = 0")
            .unwrap();
        writer
            .execute(
                "UPDATE meta SET value = 'second' WHERE key = ?1",
                [META_STORE_ID],
            )
            .unwrap();
        let wal = path.with_file_name(format!("{}-wal", crate::DATABASE_FILE));
        assert!(
            std::fs::metadata(&wal).unwrap().len() > 0,
            "the commit is in the WAL"
        );
        assert_eq!(
            with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).ok(),
            Some(Some("second".to_owned()))
        );
        drop(writer);
        // The set closes its connections, and the file goes; a new database takes the path.
        idle.clear();
        for name in ["", "-wal", "-shm"] {
            let file = path.with_file_name(format!("{}{name}", crate::DATABASE_FILE));
            let _ = std::fs::remove_file(file);
        }
        database(&space, "third");
        assert!(with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).is_err());
        assert_eq!(read().unwrap(), Some(Some("third".to_owned())));
        // A new connection notes the new file. With the old number the set keeps its identity, and
        // what it lends is the new file; with another it has none and lends nothing. Nothing forces
        // the number's reuse (tmpfs never reuses one), so either branch may be the one that runs.
        let conn = idle.connect(|| Connection::open(&path)).unwrap();
        idle.put(conn);
        assert_eq!(is_file_at(&path, idle.file()), idle.file().is_some());
        let borrowed = with_idle_connection(&space, crate::DATABASE_FILE, timeout, lent).ok();
        if idle.file().is_some() {
            assert_eq!(borrowed, Some(Some("third".to_owned())));
        } else {
            assert_eq!(borrowed, None);
        }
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
