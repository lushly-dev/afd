//! Where a repository's commits come from: its configured source, which the host fetches into a
//! bare mirror of its own before a run (the proposal's [A run]). [`GitMirror`] is the real one;
//! the scenario harness fakes this seam from a fixture's `branches` and `heads`.
//!
//! The mirror is never mounted in a machine. A run gets a bundle the mirror writes, holding only
//! the histories of `head` and `base` and Botcore release tags reachable from `base`. The host
//! checks it out inside the machine before its first step ([`checkout_commands`]), so a run
//! cannot read another branch's commits.
//!
//! Every value reaches `git` as an argument of its own, never through a shell, and a commit is
//! always a full hexadecimal id, so no caller's value can be read as an option.
//!
//! [A run]: ../../docs/features/active/loam-os/loam-os.proposal.md#a-run

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long a `git` call made while a caller waits (`run-start`'s checks) may take: well inside a
/// compiled call's 25 s deadline.
const ADMIT: Duration = Duration::from_secs(10);

/// How long the supervisor's fetch and bundle may each take.
const FETCH: Duration = Duration::from_secs(30 * 60);

/// Why the source did not answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceError {
    /// What happened, in a sentence.
    pub message: String,
}

impl SourceError {
    /// An error saying `message`.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SourceError {}

/// What the mirror holds for a run once it has fetched it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    /// The tree of `head`.
    pub tree: String,
}

/// A repository's commits, as its configured source holds them.
pub trait Source: Send + Sync {
    /// The commit `branch` points at in `repository`'s source, or `None` when it has no such
    /// branch.
    ///
    /// # Errors
    /// A [`SourceError`] when the source cannot be read.
    fn branch_head(&self, repository: &str, branch: &str) -> Result<Option<String>, SourceError>;

    /// Whether `repository`'s source holds the commit `commit` (a full id).
    ///
    /// # Errors
    /// A [`SourceError`] when the source cannot be read.
    fn contains(&self, repository: &str, commit: &str) -> Result<bool, SourceError>;

    /// Fetch `head` and `base` (full ids) and the base branch `branch` from `repository`'s
    /// source into the host's mirror, and write to `bundle` a bundle holding only what `head`
    /// and `base` reach under [`commit_ref`], plus Botcore release tags on that base history.
    ///
    /// # Errors
    /// A [`SourceError`] when the source or the mirror cannot be read or written.
    fn prepare(
        &self,
        repository: &str,
        head: &str,
        base: &str,
        branch: &str,
        bundle: &Path,
    ) -> Result<Prepared, SourceError>;

    /// Drop from `repository`'s mirror every commit the host keeps ([`commit_ref`]) that is not
    /// in what `keep` answers, the commits the host's records name, read while the mirror's lock
    /// is held, which a run's fetch also holds: or with `dry_run` only count them:
    /// how many. The objects nothing reaches then stay until Git's own housekeeping in the
    /// mirror removes them (`gc --auto`, which a later fetch runs).
    ///
    /// # Errors
    /// A [`SourceError`] when the mirror cannot be read or written, or is busy with a fetch.
    fn prune_commits(
        &self,
        repository: &str,
        keep: &dyn Fn() -> Result<BTreeSet<String>, String>,
        dry_run: bool,
    ) -> Result<usize, SourceError>;

    /// The tree of `commit` (a full id), from `repository`'s mirror, which a run's checkout
    /// fetched it into: how a run a restarted host takes up again (#4464) knows what it
    /// checked out.
    ///
    /// # Errors
    /// A [`SourceError`] when the mirror cannot be read or does not hold the commit.
    fn tree(&self, repository: &str, commit: &str) -> Result<String, SourceError>;

    /// The repositories the host has a mirror of, configured now or not: every `<name>.git` in
    /// its mirrors' folder, a link among them, which [`Self::prune_commits`] then refuses.
    ///
    /// # Errors
    /// A [`SourceError`] when the mirrors cannot be listed.
    fn mirrored(&self) -> Result<Vec<String>, SourceError>;

    /// Whether `ancestor` is an ancestor of (or equal to) `descendant` in `repository`'s mirror,
    /// after [`Self::prepare`] has fetched `descendant`: decides whether a checkpointed machine's
    /// first run may check out in place or must fall back to a cold clone (M2 step 4).
    ///
    /// # Errors
    /// A [`SourceError`] when the mirror cannot be read.
    fn is_ancestor(
        &self,
        repository: &str,
        ancestor: &str,
        descendant: &str,
    ) -> Result<bool, SourceError>;
}

/// Where [`commit_ref`] keeps the mirror's commits.
const COMMIT_REFS: &str = "refs/loam/commits/";

/// How long each of a prune's two `git` calls in a mirror may take, so a prune stays inside a
/// compiled call's deadline (`host-prune`'s budget, src/prune.rs).
pub const PRUNE_GIT: Duration = Duration::from_secs(5);

/// The ref the mirror and a run's bundle keep a commit under, so the mirror's own housekeeping
/// never drops a commit a record names (`host-prune` drops those no record names).
pub fn commit_ref(commit: &str) -> String {
    format!("{COMMIT_REFS}{commit}")
}

/// Whether `commit` is a full commit id: 40 lowercase hex digits. A SHA-256 repository is not
/// offered: the mirror and the checkout are made in Git's default (SHA-1) object format.
pub fn is_commit_id(commit: &str) -> bool {
    commit.len() == 40
        && commit
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// Both checkout paths initialize a fresh repository. Import only the bundle's selected
// release refs as tags, leaving automatic tag following off.
fn bundle_fetch(work: &str, bundle: &str, head: &str, base: &str) -> Vec<String> {
    let head_ref = commit_ref(head);
    let base_ref = commit_ref(base);
    let mut fetch = vec![
        "git",
        "-C",
        work,
        "fetch",
        "--quiet",
        "--no-tags",
        bundle,
        &head_ref,
        "refs/loam/releases/botcore-v*:refs/tags/botcore-v*",
    ];
    if base != head {
        fetch.push(&base_ref);
    }
    fetch.into_iter().map(str::to_owned).collect()
}

/// The commands the host runs in a machine, as its user and before any step, to check out a
/// run: a fresh repository in `work` (an empty volume), the run's two commits and the base's
/// Botcore release tags fetched from `bundle`, `head` checked out detached, with `branch` and
/// its remote-tracking ref (`origin/<branch>`) set to `base`, as in the lane slot. Each is an
/// argument list. Once the first step has started the host runs no `git` command there.
///
/// `GIT_CONFIG_GLOBAL=/dev/null` is set on them by the caller, so nothing an earlier run wrote
/// under the user's home could reach them even if the container were not new.
pub fn checkout_commands(
    work: &str,
    bundle: &str,
    head: &str,
    base: &str,
    branch: &str,
) -> Vec<Vec<String>> {
    let strings = |args: &[&str]| args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let local = format!("refs/heads/{branch}");
    let tracking = format!("refs/remotes/origin/{branch}");
    vec![
        strings(&[
            "git",
            "-c",
            "init.defaultBranch=loam-unborn",
            "init",
            "--quiet",
            work,
        ]),
        bundle_fetch(work, bundle, head, base),
        strings(&["git", "-C", work, "checkout", "--quiet", "--detach", head]),
        strings(&["git", "-C", work, "update-ref", &local, base]),
        strings(&["git", "-C", work, "update-ref", &tracking, base]),
    ]
}

/// The commands the host runs in a checkpointed machine on its first run when the checkpoint's
/// `head` is an ancestor of (or equal to) `base` (M2 step 4): remove the checkpoint's `.git`
/// directory so no extra commit, stash, hook or config left by the checkpoint build can survive,
/// initialize a fresh `.git`, fetch the same commits and release tags as a cold checkout,
/// seed the index from `checkpoint_head` (which `base` reaches) and refresh stat entries so tracked
/// files keep their mtimes and copy-on-write extents, clean non-ignored untracked files while
/// preserving `.gitignore`d dependencies and build outputs, check `head` out detached in place,
/// and update both `refs/heads/<branch>` and `refs/remotes/origin/<branch>` to `base`.
pub fn warm_checkout_commands(
    work: &str,
    bundle: &str,
    checkpoint_head: &str,
    head: &str,
    base: &str,
    branch: &str,
) -> Vec<Vec<String>> {
    let strings = |args: &[&str]| args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let dot_git = format!("{}/.git", work.trim_end_matches('/'));
    let local = format!("refs/heads/{branch}");
    let tracking = format!("refs/remotes/origin/{branch}");
    vec![
        strings(&["rm", "-rf", &dot_git]),
        strings(&[
            "git",
            "-c",
            "init.defaultBranch=loam-unborn",
            "init",
            "--quiet",
            work,
        ]),
        bundle_fetch(work, bundle, head, base),
        strings(&[
            "git",
            "-C",
            work,
            "update-ref",
            "--no-deref",
            "HEAD",
            checkpoint_head,
        ]),
        strings(&["git", "-C", work, "read-tree", checkpoint_head]),
        strings(&["git", "-C", work, "status", "--porcelain", "-uno"]),
        strings(&["git", "-C", work, "clean", "-fd", "--quiet"]),
        strings(&[
            "git", "-C", work, "checkout", "--quiet", "--force", "--detach", head,
        ]),
        strings(&["git", "-C", work, "update-ref", &local, base]),
        strings(&["git", "-C", work, "update-ref", &tracking, base]),
    ]
}

/// The host's own bare mirror of each repository, under `root`, fetched from the repository's
/// configured source (a directory on this computer in M1, the lane's own repository).
#[derive(Debug, Clone)]
pub struct GitMirror {
    root: PathBuf,
    sources: BTreeMap<String, String>,
    /// One fetch into the mirrors at a time, so two runs never race on a mirror's refs.
    lock: Arc<Mutex<()>>,
}

impl GitMirror {
    /// Mirrors under `root` (`<state>/loamos/mirrors`), one per repository of `sources`
    /// (repository name to its configured source), fetching one at a time under `lock`.
    pub fn new(
        root: impl Into<PathBuf>,
        sources: BTreeMap<String, String>,
        lock: Arc<Mutex<()>>,
    ) -> Self {
        Self {
            root: root.into(),
            sources,
            lock,
        }
    }

    /// Where `repository`'s mirror is.
    pub fn mirror(&self, repository: &str) -> PathBuf {
        self.root.join(format!("{repository}.git"))
    }

    fn source(&self, repository: &str) -> Result<&str, SourceError> {
        self.sources
            .get(repository)
            .map(String::as_str)
            .ok_or_else(|| SourceError::new(format!("repository `{repository}` has no source")))
    }

    /// `git` with `args` within [`ADMIT`], its standard output when it exits 0.
    fn git(args: &[&str]) -> Result<String, SourceError> {
        Self::git_for(args, ADMIT)
    }

    /// `git` with `args` within `timeout`, killed past it.
    fn git_for(args: &[&str], timeout: Duration) -> Result<String, SourceError> {
        Self::git_with(args, None, timeout)
    }

    /// Run `git` with `args` and optional `input` within `timeout`, returning exit status and
    /// captured stdout/stderr so callers can distinguish specific exit codes (such as `merge-base
    /// --is-ancestor`'s exit code 1) while still enforcing the deadline and child cleanup.
    fn run_git(
        args: &[&str],
        input: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<(std::process::ExitStatus, String, String), SourceError> {
        let mut child = Command::new("git")
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| SourceError::new(format!("cannot start git: {error}")))?;
        // Written on a thread of its own, so a child that stops reading never holds this one.
        let writer = input.and_then(|bytes| {
            child.stdin.take().map(|mut stdin| {
                std::thread::spawn(move || {
                    use std::io::Write as _;
                    let _ = stdin.write_all(&bytes);
                })
            })
        });
        let read = |pipe: Option<Box<dyn std::io::Read + Send>>| {
            std::thread::spawn(move || {
                let mut bytes = Vec::new();
                if let Some(mut pipe) = pipe {
                    let _ = pipe.read_to_end(&mut bytes);
                }
                bytes
            })
        };
        let out = read(
            child
                .stdout
                .take()
                .map(|pipe| Box::new(pipe) as Box<dyn std::io::Read + Send>),
        );
        let err = read(
            child
                .stderr
                .take()
                .map(|pipe| Box::new(pipe) as Box<dyn std::io::Read + Send>),
        );
        let started = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if started.elapsed() >= timeout => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(SourceError::new(format!(
                        "`git {}` did not finish within {} s",
                        args.join(" "),
                        timeout.as_secs()
                    )));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(error) => {
                    let _ = child.kill();
                    return Err(SourceError::new(format!("cannot wait for git: {error}")));
                }
            }
        };
        if let Some(writer) = writer {
            let _ = writer.join();
        }
        let stdout = String::from_utf8_lossy(&out.join().unwrap_or_default()).into_owned();
        let stderr = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
        Ok((status, stdout, stderr))
    }

    /// `git` with `args` and, when given, `input` on its standard input, within `timeout`.
    fn git_with(
        args: &[&str],
        input: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<String, SourceError> {
        let (status, stdout, stderr) = Self::run_git(args, input, timeout)?;
        if status.success() {
            Ok(stdout)
        } else {
            let line = stderr
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .unwrap_or("");
            Err(SourceError::new(format!(
                "`git {}` exited with {}: {line}",
                args.join(" "),
                status
            )))
        }
    }

    /// `repository`'s mirror, when it is the host's own: a folder that is no link (a symbolic
    /// link or a Windows junction) and resolves to a child of the mirrors' folder. `None` when
    /// there is none, or it holds no repository.
    fn own_mirror(&self, repository: &str) -> Result<Option<PathBuf>, SourceError> {
        let mirror = self.mirror(repository);
        let meta = match std::fs::symlink_metadata(&mirror) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(SourceError::new(format!(
                    "{} cannot be read: {error}",
                    mirror.display()
                )));
            }
        };
        let refuse = || {
            SourceError::new(format!(
                "{} is a link or not a folder of the host's own mirrors, so the host leaves it",
                mirror.display()
            ))
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(refuse());
        }
        let resolve = |path: &Path| {
            std::fs::canonicalize(path).map_err(|error| {
                SourceError::new(format!("{} cannot be resolved: {error}", path.display()))
            })
        };
        let (root, real) = (resolve(&self.root)?, resolve(&mirror)?);
        if real.parent() != Some(root.as_path()) {
            return Err(refuse());
        }
        Ok(real.join("HEAD").is_file().then_some(mirror))
    }

    /// The mirror of `repository`, made bare and empty when it does not exist yet.
    fn ensure(&self, repository: &str) -> Result<PathBuf, SourceError> {
        let mirror = self.mirror(repository);
        if !mirror.join("HEAD").is_file() {
            std::fs::create_dir_all(&self.root).map_err(|error| {
                SourceError::new(format!("cannot make {}: {error}", self.root.display()))
            })?;
            let path = mirror.to_string_lossy();
            Self::git(&["init", "--quiet", "--bare", &path])?;
        }
        Ok(mirror)
    }
}

impl Source for GitMirror {
    fn branch_head(&self, repository: &str, branch: &str) -> Result<Option<String>, SourceError> {
        let source = self.source(repository)?;
        let wanted = format!("refs/heads/{branch}");
        let out = Self::git(&["ls-remote", "--", source, &wanted])?;
        Ok(out.lines().find_map(|line| {
            let (commit, name) = line.split_once('\t')?;
            (name == wanted && is_commit_id(commit)).then(|| commit.to_owned())
        }))
    }

    fn tree(&self, repository: &str, commit: &str) -> Result<String, SourceError> {
        if !is_commit_id(commit) {
            return Err(SourceError::new("a run's commits are full commit ids"));
        }
        // The mirror a run's checkout used ([`Self::prepare`]'s), read only.
        let mirror = self.mirror(repository);
        if !mirror.join("HEAD").is_file() {
            return Err(SourceError::new(format!(
                "the host has no mirror of `{repository}`"
            )));
        }
        let mirror = mirror.to_string_lossy();
        let tree_of = format!("{commit}^{{tree}}");
        Ok(
            Self::git(&["-C", &mirror, "rev-parse", "--verify", &tree_of])?
                .trim()
                .to_owned(),
        )
    }

    /// For a source on this computer, whether it holds the commit; for any other, whether a
    /// fetch of it into the mirror succeeds.
    fn contains(&self, repository: &str, commit: &str) -> Result<bool, SourceError> {
        if !is_commit_id(commit) {
            return Ok(false);
        }
        let source = self.source(repository)?;
        if Path::new(source).is_dir() {
            let object = format!("{commit}^{{commit}}");
            return match Self::git(&["-C", source, "cat-file", "-e", &object]) {
                Ok(_) => Ok(true),
                Err(error) if error.message.contains("exited with") => {
                    // `cat-file -e` exits 128 or 1 for a commit it lacks; a source that is not a
                    // repository says so.
                    Self::git(&["-C", source, "rev-parse", "--git-dir"])?;
                    Ok(false)
                }
                Err(error) => Err(error),
            };
        }
        // A caller waits for this: a mirror busy with a run's long fetch is the host's trouble,
        // not an absent commit.
        let _held = match self.lock.try_lock() {
            Ok(held) => held,
            Err(std::sync::TryLockError::Poisoned(held)) => held.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => {
                return Err(SourceError::new(
                    "the host's mirror is fetching for a run; try again shortly",
                ));
            }
        };
        let mirror = self.ensure(repository)?;
        let mirror = mirror.to_string_lossy();
        let refspec = format!("+{commit}:{}", commit_ref(commit));
        match Self::git(&[
            "-C",
            &mirror,
            "-c",
            "protocol.version=2",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            source,
            &refspec,
        ]) {
            Ok(_) => Ok(true),
            // Git answered and the source does not hold it; a fetch that did not finish is not
            // an answer.
            Err(error) if error.message.contains("exited with") => Ok(false),
            Err(error) => Err(error),
        }
    }

    fn prepare(
        &self,
        repository: &str,
        head: &str,
        base: &str,
        branch: &str,
        bundle: &Path,
    ) -> Result<Prepared, SourceError> {
        if !is_commit_id(head) || !is_commit_id(base) {
            return Err(SourceError::new("a run's commits are full commit ids"));
        }
        let source = self.source(repository)?;
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mirror = self.ensure(repository)?;
        let mirror = mirror.to_string_lossy().into_owned();
        // Protocol version 2 lets a fetch ask for a commit no ref advertises, as the lane's
        // folded `validatedHead` may be.
        let mut refspecs = vec![format!("+{head}:{}", commit_ref(head))];
        if base != head {
            refspecs.push(format!("+{base}:{}", commit_ref(base)));
        }
        let branch_spec = format!("+refs/heads/{branch}:refs/heads/{branch}");
        let mut args: Vec<&str> = vec![
            "-C",
            &mirror,
            "-c",
            "protocol.version=2",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--prune",
            "--",
            source,
        ];
        // Refresh a private namespace in this same fetch, including deletions. Neither
        // mirror-local tags nor a previous run's view of the source are authoritative.
        args.push("+refs/tags/botcore-v*:refs/loam/releases/botcore-v*");
        args.extend(refspecs.iter().map(String::as_str));
        args.push(&branch_spec);
        if Self::git_for(&args, FETCH).is_err() {
            // The base branch may be gone from the source; the run's own commits are what count.
            let without = &args[..args.len() - 1];
            Self::git_for(without, FETCH)?;
        }
        let tree_of = format!("{head}^{{tree}}");
        let tree = Self::git(&["-C", &mirror, "rev-parse", "--verify", &tree_of])?
            .trim()
            .to_owned();
        let target = bundle.to_string_lossy();
        let head_ref = commit_ref(head);
        let base_ref = commit_ref(base);
        let mut bundling: Vec<&str> = vec![
            "-C", &mirror, "bundle", "create", "--quiet", &target, &head_ref,
        ];
        if base != head {
            bundling.push(&base_ref);
        }
        // --merged tests the peeled commit against the pinned base, even when the
        // branch has advanced. Bundle the ref itself to retain the annotation.
        let releases = Self::git_for(
            &[
                "-C",
                &mirror,
                "for-each-ref",
                "--merged",
                base,
                "--format=%(refname)",
                "refs/loam/releases/botcore-v*",
            ],
            FETCH,
        )?;
        bundling.extend(releases.lines().filter(|name| {
            name.strip_prefix("refs/loam/releases/botcore-v")
                .is_some_and(|version| {
                    version
                        .split('.')
                        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                })
        }));
        Self::git_for(&bundling, FETCH)?;
        Ok(Prepared { tree })
    }

    fn prune_commits(
        &self,
        repository: &str,
        keep: &dyn Fn() -> Result<BTreeSet<String>, String>,
        dry_run: bool,
    ) -> Result<usize, SourceError> {
        let Some(mirror) = self.own_mirror(repository)? else {
            return Ok(0);
        };
        // A caller waits for this, so a mirror busy with a run's long fetch is skipped, not
        // waited for: the next prune drops what this one could not.
        let _held = match self.lock.try_lock() {
            Ok(held) => held,
            Err(std::sync::TryLockError::Poisoned(held)) => held.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => {
                return Err(SourceError::new(
                    "the host's mirror is fetching for a run, so its commits are left for the next prune",
                ));
            }
        };
        let mirror = mirror.to_string_lossy().into_owned();
        let listed = Self::git_for(
            &[
                "-C",
                &mirror,
                "for-each-ref",
                "--format=%(refname)",
                COMMIT_REFS,
            ],
            PRUNE_GIT,
        )?;
        // Read only now, inside the lock: a run whose record was written since the prune began,
        // and whose fetch waits for this lock, keeps its commits.
        let keep = keep().map_err(|message| {
            SourceError::new(format!("the host's records cannot be read: {message}"))
        })?;
        let unnamed: Vec<&str> = listed
            .lines()
            .map(str::trim)
            .filter(|name| {
                name.strip_prefix(COMMIT_REFS)
                    .is_some_and(|commit| is_commit_id(commit) && !keep.contains(commit))
            })
            .collect();
        if dry_run || unnamed.is_empty() {
            return Ok(unnamed.len());
        }
        // One transaction for all of them, each ref named whole, so no name is read as an option.
        let mut input = String::new();
        for name in &unnamed {
            input.push_str("delete ");
            input.push_str(name);
            input.push('\n');
        }
        Self::git_with(
            &["-C", &mirror, "update-ref", "--stdin"],
            Some(input.into_bytes()),
            PRUNE_GIT,
        )?;
        Ok(unnamed.len())
    }

    fn mirrored(&self) -> Result<Vec<String>, SourceError> {
        let entries = match std::fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(SourceError::new(format!(
                    "{} cannot be read: {error}",
                    self.root.display()
                )));
            }
        };
        let mut names = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| {
                SourceError::new(format!("{} cannot be read: {error}", self.root.display()))
            })?;
            if let Some(name) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_suffix(".git"))
            {
                names.push(name.to_owned());
            }
        }
        names.sort();
        Ok(names)
    }

    fn is_ancestor(
        &self,
        repository: &str,
        ancestor: &str,
        descendant: &str,
    ) -> Result<bool, SourceError> {
        if !is_commit_id(ancestor) || !is_commit_id(descendant) {
            return Err(SourceError::new("a run's commits are full commit ids"));
        }
        if ancestor == descendant {
            return Ok(true);
        }
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mirror = self.mirror(repository);
        if !mirror.join("HEAD").is_file() {
            return Err(SourceError::new(format!(
                "the host has no mirror of `{repository}`"
            )));
        }
        let mirror = mirror.to_string_lossy().into_owned();
        let descendant_obj = format!("{descendant}^{{commit}}");
        Self::git(&["-C", &mirror, "cat-file", "-e", &descendant_obj])?;
        let ancestor_obj = format!("{ancestor}^{{commit}}");
        match Self::git(&["-C", &mirror, "cat-file", "-e", &ancestor_obj]) {
            Ok(_) => {}
            Err(error) if error.message.contains("exited with") => {
                // `descendant` is complete in the mirror; an `ancestor` absent from it cannot be
                // an ancestor of `descendant`.
                return Ok(false);
            }
            Err(error) => return Err(error),
        }
        let (status, _, stderr) = Self::run_git(
            &[
                "-C",
                &mirror,
                "merge-base",
                "--is-ancestor",
                ancestor,
                descendant,
            ],
            None,
            ADMIT,
        )?;
        match status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => {
                let line = stderr
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .unwrap_or("");
                Err(SourceError::new(format!(
                    "`git merge-base --is-ancestor` exited with {status}: {line}",
                )))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_commit_id_is_full_lowercase_hex() {
        assert!(is_commit_id(&"a".repeat(40)));
        assert!(!is_commit_id(&"0".repeat(64)));
        assert!(!is_commit_id(&"a".repeat(39)));
        assert!(!is_commit_id(&"A".repeat(40)));
        assert!(!is_commit_id(&format!("-{}", "a".repeat(39))));
        assert!(!is_commit_id("main"));
    }

    #[test]
    fn the_checkout_sets_the_base_branch_and_its_tracking_ref_to_base() {
        let head = "a".repeat(40);
        let base = "b".repeat(40);
        let commands = checkout_commands("/loam/work", "/tmp/run.bundle", &head, &base, "main");
        let joined: Vec<String> = commands.iter().map(|args| args.join(" ")).collect();
        assert_eq!(
            joined[2],
            format!("git -C /loam/work checkout --quiet --detach {head}")
        );
        assert_eq!(
            joined[3],
            format!("git -C /loam/work update-ref refs/heads/main {base}")
        );
        assert_eq!(
            joined[4],
            format!("git -C /loam/work update-ref refs/remotes/origin/main {base}")
        );
        // One commit is fetched once.
        let same = checkout_commands("/w", "/b", &head, &head, "main");
        assert_eq!(same[1].iter().filter(|arg| arg.contains(&head)).count(), 1);
    }

    #[test]
    fn warm_checkout_rebuilds_git_metadata_cleans_untracked_and_sets_base_refs() {
        let cp = "c".repeat(40);
        let head = "a".repeat(40);
        let base = "b".repeat(40);
        let commands =
            warm_checkout_commands("/loam/work", "/tmp/run.bundle", &cp, &head, &base, "main");
        let joined: Vec<String> = commands.iter().map(|args| args.join(" ")).collect();
        assert_eq!(joined.len(), 10);
        assert_eq!(joined[0], "rm -rf /loam/work/.git");
        assert_eq!(
            joined[1],
            "git -c init.defaultBranch=loam-unborn init --quiet /loam/work"
        );
        assert!(
            joined[2].starts_with("git -C /loam/work fetch --quiet --no-tags /tmp/run.bundle"),
            "{joined:?}"
        );
        assert_eq!(
            joined[3],
            format!("git -C /loam/work update-ref --no-deref HEAD {cp}")
        );
        assert_eq!(joined[4], format!("git -C /loam/work read-tree {cp}"));
        assert_eq!(joined[5], "git -C /loam/work status --porcelain -uno");
        assert_eq!(joined[6], "git -C /loam/work clean -fd --quiet");
        assert_eq!(
            joined[7],
            format!("git -C /loam/work checkout --quiet --force --detach {head}")
        );
        assert_eq!(
            joined[8],
            format!("git -C /loam/work update-ref refs/heads/main {base}")
        );
        assert_eq!(
            joined[9],
            format!("git -C /loam/work update-ref refs/remotes/origin/main {base}")
        );
        // One commit is fetched once.
        let same = warm_checkout_commands("/w", "/b", &cp, &head, &head, "main");
        assert_eq!(same[2].iter().filter(|arg| arg.contains(&head)).count(), 1);
    }
}
