//! The data directory: where it is, what is in it, and the lock that says
//! which process owns the store (the specification's section 3.1).

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// The environment variable that names the data directory.
pub const HOME_VARIABLE: &str = "LOAM_MAIL_HOME";

/// The directory's name under the platform's application-data directory.
const DIRECTORY_NAME: &str = "loam-mail";

/// The data directory. Everything the engine keeps is under it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Home {
    root: PathBuf,
}

/// Why the data directory could not be found or taken.
#[derive(Debug)]
pub enum HomeError {
    /// No variable names the directory and the platform's default could not be worked out.
    Unknown,
    /// Another process holds the lock: it owns the store.
    InUse,
    /// The file system refused.
    Io(io::Error),
}

impl std::fmt::Display for HomeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unknown => write!(
                f,
                "the data directory is not known; set {HOME_VARIABLE} to a directory"
            ),
            Self::InUse => write!(f, "another process owns the store"),
            Self::Io(error) => write!(f, "the data directory could not be used: {error}"),
        }
    }
}

impl std::error::Error for HomeError {}

impl From<io::Error> for HomeError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl Home {
    /// The directory named by `LOAM_MAIL_HOME`, or the platform's
    /// application-data directory for `loam-mail`. `variable` reads the
    /// environment, so that tests need not change the process's own.
    ///
    /// # Errors
    /// [`HomeError::Unknown`] when neither is set.
    pub fn resolve(variable: impl Fn(&str) -> Option<String>) -> Result<Self, HomeError> {
        let set = |name: &str| variable(name).filter(|value| !value.is_empty());
        if let Some(named) = set(HOME_VARIABLE) {
            return Ok(Self::at(named));
        }
        let base = if cfg!(target_os = "macos") {
            set("HOME").map(|home| Path::new(&home).join("Library/Application Support"))
        } else if cfg!(windows) {
            // The local profile: half a million files should not roam.
            set("LOCALAPPDATA").map(PathBuf::from)
        } else {
            // A relative value is ignored, as the XDG specification says.
            set("XDG_DATA_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .or_else(|| set("HOME").map(|home| Path::new(&home).join(".local/share")))
        };
        base.map(|base| Self::at(base.join(DIRECTORY_NAME)))
            .ok_or(HomeError::Unknown)
    }

    /// The data directory at `root`, which need not exist yet.
    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The directory itself.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The store's database file.
    #[must_use]
    pub fn database(&self) -> PathBuf {
        self.root.join("mail.sqlite3")
    }

    /// The log's directory.
    #[must_use]
    pub fn blobs(&self) -> PathBuf {
        self.root.join("blobs")
    }

    /// The search index's directory.
    #[must_use]
    pub fn index(&self) -> PathBuf {
        self.root.join("index")
    }

    /// The lock file.
    #[must_use]
    pub fn lock_file(&self) -> PathBuf {
        self.root.join("lock")
    }

    /// Creates the directory if it is missing, readable by the person's user
    /// account alone, and takes the lock.
    ///
    /// # Errors
    /// [`HomeError::InUse`] when another process holds the lock.
    pub fn lock(&self) -> Result<HomeLock, HomeError> {
        create_private_dir(&self.root)?;
        // A directory that was already there may be open to others. A link to
        // it is the person's own, so what it names is closed.
        let root = fs::canonicalize(&self.root)?;
        #[cfg(windows)]
        refuse_anothers(&root)?;
        make_private_dir(&root)?;
        let file = open_private_file(&self.lock_file())?;
        match file.try_lock() {
            Ok(()) => Ok(HomeLock { file }),
            Err(fs::TryLockError::WouldBlock) => Err(HomeError::InUse),
            Err(fs::TryLockError::Error(error)) => Err(HomeError::Io(error)),
        }
    }
}

/// The lock on a data directory. The process that holds it owns the store;
/// dropping it, or the process ending, releases it.
///
/// On Linux and macOS, a process that ends without dropping it while a child
/// of its own is between fork and exec leaves the store locked until that
/// child execs; and a child forked without an exec that dropped a copy of it
/// would unlock its parent's store. The engine spawns no processes, so
/// neither can happen in it.
#[derive(Debug)]
pub struct HomeLock {
    file: File,
}

impl Drop for HomeLock {
    /// Unlocks before the file closes. On Linux and macOS the lock belongs to
    /// the open file description, which a child process forked on another
    /// thread shares until it execs; closing our descriptor alone would leave
    /// the store locked through that window, and the next engine in this
    /// process would be refused as if another process owned it (#2855). An
    /// explicit unlock through any descriptor of the description releases it
    /// at once.
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Creates `path` and any missing parents; the directories it creates are
/// their owner's alone: `0700`, or on Windows an access list that names only
/// the owner and that what is made in them inherits.
#[cfg(not(windows))]
pub(crate) fn create_private_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

/// Creates `path` and any missing parents; the directories it creates are
/// their owner's alone: `0700`, or on Windows an access list that names only
/// the owner and that what is made in them inherits.
#[cfg(windows)]
pub(crate) fn create_private_dir(path: &Path) -> io::Result<()> {
    if path.as_os_str().is_empty() || path.is_dir() {
        return Ok(());
    }
    let made = match loam_mail_windows::create_dir(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => match path.parent() {
            Some(parent) => {
                create_private_dir(parent)?;
                loam_mail_windows::create_dir(path)
            }
            None => Err(error),
        },
        made => made,
    };
    match made {
        // Another process or thread made it first.
        Err(_) if path.is_dir() => Ok(()),
        made => made,
    }
}

/// Refuses a directory that others may use and that holds files, none of them
/// a mail store: the variable names something else's. Closing it would take
/// everyone else's access to all in it, and nothing could give that back.
#[cfg(windows)]
fn refuse_anothers(root: &Path) -> io::Result<()> {
    let home = Home::at(root);
    if loam_mail_windows::is_owner_only(root)? || home.database().is_file() {
        return Ok(());
    }
    // What the engine may have made before its first store.
    let own = [home.lock_file(), crate::journal::path(&home)];
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        if !own.contains(&path) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "`{}` holds files that are not a mail store's and others may use it; set {HOME_VARIABLE} to a new or empty directory",
                    root.display()
                ),
            ));
        }
    }
    Ok(())
}

/// Closes an existing directory to everyone but its owner: to `0700`, which
/// closes what it holds too. Windows lets a user through a directory they may
/// not list, so there, when it was open, each thing in it is closed as well.
pub(crate) fn make_private_dir(path: &Path) -> io::Result<()> {
    make_private(path, 0o700)
}

/// Closes an existing file to everyone but its owner.
pub(crate) fn make_private_file(path: &Path) -> io::Result<()> {
    make_private(path, 0o600)
}

#[cfg(not(windows))]
fn make_private(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if path.metadata()?.permissions().mode() & 0o777 != mode {
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    Ok(())
}

#[cfg(windows)]
fn make_private(path: &Path, _mode: u32) -> io::Result<()> {
    loam_mail_windows::restrict(path)
}

/// Creates a new file that is its owner's alone before it holds a byte
/// (`0600`, or on Windows an access list that names only the owner), open
/// for reading and writing. What is already at `path` is refused.
pub(crate) fn create_private_file(path: &Path) -> io::Result<File> {
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
    #[cfg(windows)]
    loam_mail_windows::create_file(path)
}

/// Opens the file at `path` for reading and writing with what it holds,
/// creating it as [`create_private_file`] does when it is missing. A file
/// that was there keeps who may use it; see [`make_private_file`].
pub(crate) fn open_private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.create(true).truncate(false).mode(0o600).open(path)
    }
    // It is nearly always there, so it is looked for first.
    #[cfg(windows)]
    match options.open(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => match create_private_file(path) {
            // Another process or thread made it first.
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => options.open(path),
            created => created,
        },
        opened => opened,
    }
}

/// Puts `bytes` at `path` in a new file that is its owner's alone, replacing
/// what was there by a rename: whoever could read that cannot read this, and
/// a reader never sees half of it.
pub(crate) fn replace_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    let unique = NEXT.fetch_add(1, Ordering::Relaxed);
    name.push(format!(".{}.{unique}.partial", std::process::id()));
    let partial = path.with_file_name(name);
    // A process of the same id may have stopped before its rename.
    let _ = fs::remove_file(&partial);
    let mut file = create_private_file(&partial)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    let replaced = written.and_then(|()| fs::rename(&partial, path));
    if replaced.is_err() {
        let _ = fs::remove_file(&partial);
    }
    replaced
}

/// What the integration tests assert of the engine's private files, for the
/// crate's own tests.
#[cfg(test)]
#[path = "../tests/support/private.rs"]
pub(crate) mod private;

#[cfg(test)]
mod tests {
    use super::{Home, HomeError};

    /// A forked child shares the lock's open file description until it
    /// execs. A second descriptor of the same description stands in for it:
    /// once the lock is dropped, the store is free though that descriptor is
    /// still open (#2855).
    #[test]
    fn a_shared_descriptor_does_not_keep_a_dropped_lock() {
        let directory = tempfile::tempdir().expect("a temporary directory");
        let home = Home::at(directory.path().join("data"));
        let held = home.lock().expect("the first lock");
        let shared = held.file.try_clone().expect("a second descriptor");
        assert!(matches!(home.lock(), Err(HomeError::InUse)));
        drop(held);
        let again = home.lock();
        drop(shared);
        assert!(again.is_ok(), "{:?}", again.err());
    }

    /// The same with a real child process that holds the description, as one
    /// forked on another thread holds it until it execs.
    #[cfg(unix)]
    #[test]
    fn a_child_holding_the_lock_s_description_does_not_keep_a_dropped_lock() {
        use std::process::{Command, Stdio};
        let directory = tempfile::tempdir().expect("a temporary directory");
        let home = Home::at(directory.path().join("data"));
        let held = home.lock().expect("the first lock");
        let shared = held.file.try_clone().expect("a second descriptor");
        let mut child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::from(shared))
            .spawn()
            .expect("sleep starts");
        drop(held);
        let again = home.lock();
        let _ = child.kill();
        let _ = child.wait();
        assert!(again.is_ok(), "{:?}", again.err());
    }

    /// What the variable names by mistake keeps everyone's access.
    #[cfg(windows)]
    #[test]
    fn a_directory_of_something_elses_files_is_refused_and_left_open() {
        let directory = tempfile::tempdir().expect("a temporary directory");
        let path = directory.path().join("shared");
        std::fs::create_dir(&path).expect("a directory");
        let file = path.join("report.txt");
        std::fs::write(&file, "theirs").expect("a file in it");
        super::private::open_to_others(&path);
        super::private::open_to_others(&file);
        let refused = Home::at(&path).lock().expect_err("it is refused");
        assert!(matches!(refused, HomeError::Io(_)), "{refused}");
        assert!(refused.to_string().contains("LOAM_MAIL_HOME"), "{refused}");
        for path in [&path, &file] {
            assert!(!loam_mail_windows::is_owner_only(path).expect("its access list"));
        }
        // Emptied, it may be the engine's.
        std::fs::remove_file(&file).expect("the file is removed");
        drop(Home::at(&path).lock().expect("the lock"));
        super::private::assert_private_dir(&path);
    }

    /// One its owner cannot write in would fail at the next file made there.
    #[cfg(unix)]
    #[test]
    fn a_directory_its_owner_may_not_write_in_is_made_writable_too() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().expect("a temporary directory");
        let path = directory.path().join("attachments");
        std::fs::create_dir(&path).expect("a directory");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o500)).expect("its mode");
        super::make_private_dir(&path).expect("it is made private");
        super::private::assert_private_dir(&path);
    }
}
