//! `skill-export`: write the skills of the host and loaded plugins to a directory (the CLI
//! delivery path of specification section 8.3).
//!
//! Each skill goes to `<dir>/<name>/`, with the files at their paths and an origin file beside
//! them. An existing file that differs is never overwritten unless `force` is true, and nothing
//! is written when any file would be refused. On Unix, every directory component from `/` down to
//! each target file is walked with `openat(..., O_DIRECTORY | O_NOFOLLOW)` and retained as an
//! anchored descriptor through inspection and writing, preventing symlink redirection and
//! silent non-`force` overwrites. Skills are untrusted content: the files are copied as bytes and
//! never read for instructions.

use super::{Builtin, blocking, returns_object};
use crate::plugins::{
    LoadedPlugins, LoadedSkill, ORIGIN_FILE, SkillOrigin, legacy_plugin_origin_file, origin_file,
};
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure, success,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};

struct Handler {
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
}

/// One file to write: where, what, and what is there now.
struct Target {
    skill: String,
    relative: String,
    path: PathBuf,
    bytes: Vec<u8>,
    state: State,
}

#[derive(PartialEq, Eq)]
enum State {
    Absent,
    Same,
    /// Existing pre-phase-7 `.umbel-origin.json` matching this exact plugin skill; re-verified
    /// against these exact bytes before upgrading in place so concurrent edits are never
    /// silently overwritten.
    Upgrade(Vec<u8>),
    Differs,
}

fn invalid(message: String, suggestion: &str) -> CommandError {
    CommandError::new(afd::error_codes::VALIDATION_ERROR, message)
        .with_suggestion(suggestion)
        .with_retryable(false)
}

fn io_error(path: &Path, error: &std::io::Error) -> CommandError {
    CommandError::new(
        afd::error_codes::INTERNAL_ERROR,
        format!("cannot write {}: {error}", path.display()),
    )
    .with_suggestion("Check that the directory is writable and has room.")
    .with_retryable(false)
}

fn symlink_refusal(path: &Path) -> CommandError {
    invalid(
        format!(
            "{} is a symbolic link or not a directory, so the export will not write through it",
            path.display()
        ),
        "Remove it or export to another directory.",
    )
}

fn non_regular_refusal(path: &Path) -> CommandError {
    invalid(
        format!(
            "{} exists and is not a regular file, so the export will not write through it",
            path.display()
        ),
        "Remove it or export to another directory.",
    )
}

fn already_exists_error(paths: Vec<String>) -> CommandError {
    let mut details = HashMap::new();
    details.insert("differs".to_owned(), json!(paths));
    CommandError::new(
        afd::error_codes::ALREADY_EXISTS,
        format!(
            "{} file(s) already exist with other content; nothing was written",
            paths.len()
        ),
    )
    .with_suggestion("Pass force=true to overwrite them, or export to another directory.")
    .with_retryable(false)
    .with_details(details)
}

fn classify_existing(
    existing: &[u8],
    bytes: &[u8],
    relative: &str,
    legacy_origin: Option<&[u8]>,
) -> State {
    if existing == bytes {
        State::Same
    } else if relative == ORIGIN_FILE
        && let Some(legacy) = legacy_origin
        && existing == legacy
    {
        State::Upgrade(legacy.to_vec())
    } else {
        State::Differs
    }
}

/// Replace an open file's contents in place after verifying it is a regular file and (for
/// `Upgrade` without `force`) that its bytes still match `expected_legacy`.
fn rewrite_verified_upgrade(
    file: &mut fs::File,
    path: &Path,
    expected_legacy: &[u8],
    new_bytes: &[u8],
) -> Result<(), CommandError> {
    let meta = file.metadata().map_err(|error| io_error(path, &error))?;
    if !meta.is_file() {
        return Err(non_regular_refusal(path));
    }
    let mut current = Vec::new();
    file.read_to_end(&mut current)
        .map_err(|error| io_error(path, &error))?;
    if current == new_bytes {
        return Ok(());
    }
    if current != expected_legacy {
        return Err(already_exists_error(vec![path.display().to_string()]));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| io_error(path, &error))?;
    file.set_len(0).map_err(|error| io_error(path, &error))?;
    file.write_all(new_bytes)
        .map_err(|error| io_error(path, &error))?;
    Ok(())
}

#[cfg(unix)]
mod platform {
    use super::*;
    use rustix::fd::OwnedFd;
    use rustix::fs::{CWD, Mode, OFlags, mkdirat, openat};
    use rustix::io::Errno;

    const DIR_NOFOLLOW: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    const DIR_FOLLOW_SYS: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::CLOEXEC);

    /// On macOS, `/var`, `/tmp` and `/etc` at the filesystem root are OS-owned symlinks into
    /// `/private/*`. Skip `O_NOFOLLOW` only for those exact depth-1 system symlinks when walking
    /// `root`'s ancestors so temporary directories under `/var/folders/...` still reject any
    /// user-controlled symlink.
    fn is_macos_system_symlink(path: &Path) -> bool {
        cfg!(target_os = "macos") && matches!(path.to_str(), Some("/var" | "/tmp" | "/etc"))
    }

    /// Walk `abs_root` component-by-component from `/` using `openat(..., O_DIRECTORY | O_NOFOLLOW)`.
    /// When `create` is false, stops and returns `Ok(None)` at the first missing component (after
    /// verifying every existing ancestor). When `create` is true, creates missing tail directories
    /// with `mkdirat` and returns the anchored `OwnedFd` for `abs_root`.
    pub(super) fn walk_root(
        abs_root: &Path,
        create: bool,
    ) -> Result<Option<OwnedFd>, CommandError> {
        let mut dir_fd = openat(CWD, "/", DIR_FOLLOW_SYS, Mode::empty())
            .map_err(|err| io_error(Path::new("/"), &std::io::Error::from(err)))?;
        let mut current = PathBuf::from("/");
        for component in abs_root.components() {
            match component {
                Component::RootDir | Component::CurDir => continue,
                Component::ParentDir => {
                    current.pop();
                    dir_fd = openat(&dir_fd, "..", DIR_NOFOLLOW, Mode::empty())
                        .map_err(|err| io_error(&current, &std::io::Error::from(err)))?;
                }
                Component::Prefix(_) => {
                    return Err(invalid(
                        format!("{} has an unsupported path component", abs_root.display()),
                        "Pass a normal directory path.",
                    ));
                }
                Component::Normal(segment) => {
                    current.push(segment);
                    let flags = if is_macos_system_symlink(&current) {
                        DIR_FOLLOW_SYS
                    } else {
                        DIR_NOFOLLOW
                    };
                    match openat(&dir_fd, segment, flags, Mode::empty()) {
                        Ok(next) => dir_fd = next,
                        Err(Errno::NOENT) if !create => return Ok(None),
                        Err(Errno::NOENT) => {
                            if let Err(err) = mkdirat(&dir_fd, segment, Mode::from_raw_mode(0o755))
                                && err != Errno::EXIST
                            {
                                return Err(io_error(&current, &std::io::Error::from(err)));
                            }
                            dir_fd =
                                openat(&dir_fd, segment, flags, Mode::empty()).map_err(|err| {
                                    if err == Errno::LOOP || err == Errno::NOTDIR {
                                        symlink_refusal(&current)
                                    } else {
                                        io_error(&current, &std::io::Error::from(err))
                                    }
                                })?;
                        }
                        Err(Errno::LOOP | Errno::NOTDIR) => return Err(symlink_refusal(&current)),
                        Err(err) => return Err(io_error(&current, &std::io::Error::from(err))),
                    }
                }
            }
        }
        Ok(Some(dir_fd))
    }

    /// Walk `subpath` relative to `anchor` with `openat(..., O_DIRECTORY | O_NOFOLLOW)`.
    /// Returns `Ok(None)` when `create` is false and a segment is absent.
    fn walk_below(
        anchor: &OwnedFd,
        base: &Path,
        subpath: &Path,
        create: bool,
    ) -> Result<Option<OwnedFd>, CommandError> {
        let mut current_fd: Option<OwnedFd> = None;
        let mut current_path = base.to_path_buf();
        for component in subpath.components() {
            let Component::Normal(segment) = component else {
                return Err(invalid(
                    format!("unexpected path component in {}", subpath.display()),
                    "Export to a normal directory.",
                ));
            };
            current_path.push(segment);
            let parent = current_fd.as_ref().unwrap_or(anchor);
            match openat(parent, segment, DIR_NOFOLLOW, Mode::empty()) {
                Ok(next) => current_fd = Some(next),
                Err(Errno::NOENT) if !create => return Ok(None),
                Err(Errno::NOENT) => {
                    if let Err(err) = mkdirat(parent, segment, Mode::from_raw_mode(0o755))
                        && err != Errno::EXIST
                    {
                        return Err(io_error(&current_path, &std::io::Error::from(err)));
                    }
                    let next =
                        openat(parent, segment, DIR_NOFOLLOW, Mode::empty()).map_err(|err| {
                            if err == Errno::LOOP || err == Errno::NOTDIR {
                                symlink_refusal(&current_path)
                            } else {
                                io_error(&current_path, &std::io::Error::from(err))
                            }
                        })?;
                    current_fd = Some(next);
                }
                Err(Errno::LOOP | Errno::NOTDIR) => return Err(symlink_refusal(&current_path)),
                Err(err) => return Err(io_error(&current_path, &std::io::Error::from(err))),
            }
        }
        match current_fd {
            Some(fd) => Ok(Some(fd)),
            None => {
                // `subpath` was empty; re-open `.` on anchor to return an owned handle.
                let dup = openat(anchor, ".", DIR_NOFOLLOW, Mode::empty())
                    .map_err(|err| io_error(base, &std::io::Error::from(err)))?;
                Ok(Some(dup))
            }
        }
    }

    pub(super) fn inspect_target(
        root_fd: Option<&OwnedFd>,
        root: &Path,
        skill_name: &str,
        relative: &str,
        bytes: &[u8],
        legacy_origin: Option<&[u8]>,
    ) -> Result<State, CommandError> {
        let Some(anchor) = root_fd else {
            return Ok(State::Absent);
        };
        let rel_path = Path::new(skill_name).join(relative);
        let full_path = root.join(&rel_path);
        let parent_rel = rel_path.parent().unwrap_or_else(|| Path::new(""));
        let Some(parent_fd) = walk_below(anchor, root, parent_rel, false)? else {
            return Ok(State::Absent);
        };
        let file_name = rel_path.file_name().ok_or_else(|| {
            invalid(
                format!("{} has no file name", full_path.display()),
                "Export to a normal directory.",
            )
        })?;
        match openat(
            &parent_fd,
            file_name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Err(Errno::NOENT) => Ok(State::Absent),
            Err(Errno::LOOP) => Err(non_regular_refusal(&full_path)),
            Err(err) => Err(io_error(&full_path, &std::io::Error::from(err))),
            Ok(fd) => {
                let mut file = fs::File::from(fd);
                let meta = file
                    .metadata()
                    .map_err(|error| io_error(&full_path, &error))?;
                if !meta.is_file() {
                    return Err(non_regular_refusal(&full_path));
                }
                let mut existing = Vec::new();
                file.read_to_end(&mut existing)
                    .map_err(|error| io_error(&full_path, &error))?;
                Ok(classify_existing(&existing, bytes, relative, legacy_origin))
            }
        }
    }

    pub(super) fn write_target(
        anchor: &OwnedFd,
        root: &Path,
        target: &Target,
        force: bool,
    ) -> Result<(), CommandError> {
        let rel_path = Path::new(&target.skill).join(&target.relative);
        let parent_rel = rel_path.parent().unwrap_or_else(|| Path::new(""));
        let parent_fd = walk_below(anchor, root, parent_rel, true)?.ok_or_else(|| {
            io_error(
                &target.path,
                &std::io::Error::from_raw_os_error(libc_enoent()),
            )
        })?;
        let file_name = rel_path.file_name().ok_or_else(|| {
            invalid(
                format!("{} has no file name", target.path.display()),
                "Export to a normal directory.",
            )
        })?;
        if force {
            let fd = openat(
                &parent_fd,
                file_name,
                OFlags::WRONLY
                    | OFlags::CREATE
                    | OFlags::TRUNC
                    | OFlags::NOFOLLOW
                    | OFlags::NONBLOCK
                    | OFlags::CLOEXEC,
                Mode::from_raw_mode(0o644),
            )
            .map_err(|err| {
                if err == Errno::LOOP {
                    non_regular_refusal(&target.path)
                } else {
                    io_error(&target.path, &std::io::Error::from(err))
                }
            })?;
            let mut file = fs::File::from(fd);
            let meta = file
                .metadata()
                .map_err(|error| io_error(&target.path, &error))?;
            if !meta.is_file() {
                return Err(non_regular_refusal(&target.path));
            }
            file.write_all(&target.bytes)
                .map_err(|error| io_error(&target.path, &error))?;
            return Ok(());
        }
        match &target.state {
            State::Same => Ok(()),
            State::Absent => {
                let fd = openat(
                    &parent_fd,
                    file_name,
                    OFlags::WRONLY
                        | OFlags::CREATE
                        | OFlags::EXCL
                        | OFlags::NOFOLLOW
                        | OFlags::NONBLOCK
                        | OFlags::CLOEXEC,
                    Mode::from_raw_mode(0o644),
                )
                .map_err(|err| match err {
                    Errno::EXIST => already_exists_error(vec![target.path.display().to_string()]),
                    Errno::LOOP => non_regular_refusal(&target.path),
                    other => io_error(&target.path, &std::io::Error::from(other)),
                })?;
                let mut file = fs::File::from(fd);
                file.write_all(&target.bytes)
                    .map_err(|error| io_error(&target.path, &error))?;
                Ok(())
            }
            State::Upgrade(expected_legacy) => {
                let fd = openat(
                    &parent_fd,
                    file_name,
                    OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .map_err(|err| match err {
                    Errno::LOOP => non_regular_refusal(&target.path),
                    Errno::NOENT => already_exists_error(vec![target.path.display().to_string()]),
                    other => io_error(&target.path, &std::io::Error::from(other)),
                })?;
                let mut file = fs::File::from(fd);
                rewrite_verified_upgrade(&mut file, &target.path, expected_legacy, &target.bytes)
            }
            State::Differs => Err(already_exists_error(vec![
                target.path.display().to_string(),
            ])),
        }
    }

    fn libc_enoent() -> i32 {
        Errno::NOENT.raw_os_error()
    }
}

#[cfg(not(unix))]
mod platform {
    use super::*;

    pub(super) fn check_ancestors(path: &Path) -> Result<(), CommandError> {
        let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
        let mut current = PathBuf::new();
        for component in abs.components() {
            current.push(component);
            if matches!(
                component,
                Component::RootDir | Component::Prefix(_) | Component::CurDir
            ) {
                continue;
            }
            match fs::symlink_metadata(&current) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(io_error(&current, &error)),
                Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                    return Err(symlink_refusal(&current));
                }
                Ok(_) => {}
            }
        }
        Ok(())
    }

    pub(super) fn inspect_target(
        root: &Path,
        skill_name: &str,
        relative: &str,
        bytes: &[u8],
        legacy_origin: Option<&[u8]>,
    ) -> Result<State, CommandError> {
        let path = root.join(skill_name).join(relative);
        if let Some(parent) = path.parent() {
            check_ancestors(parent)?;
        }
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(State::Absent),
            Err(error) => Err(io_error(&path, &error)),
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                Err(non_regular_refusal(&path))
            }
            Ok(_) => {
                let mut file = fs::File::open(&path).map_err(|error| io_error(&path, &error))?;
                let mut existing = Vec::new();
                file.read_to_end(&mut existing)
                    .map_err(|error| io_error(&path, &error))?;
                Ok(classify_existing(&existing, bytes, relative, legacy_origin))
            }
        }
    }

    pub(super) fn write_target(target: &Target, force: bool) -> Result<(), CommandError> {
        if let Some(parent) = target.path.parent() {
            check_ancestors(parent)?;
            fs::create_dir_all(parent).map_err(|error| io_error(parent, &error))?;
        }
        if let Ok(meta) = fs::symlink_metadata(&target.path)
            && (meta.file_type().is_symlink() || !meta.is_file())
        {
            return Err(non_regular_refusal(&target.path));
        }
        if force {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&target.path)
                .map_err(|error| io_error(&target.path, &error))?;
            file.write_all(&target.bytes)
                .map_err(|error| io_error(&target.path, &error))?;
            return Ok(());
        }
        match &target.state {
            State::Same => Ok(()),
            State::Absent => {
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target.path)
                    .map_err(|error| {
                        if error.kind() == std::io::ErrorKind::AlreadyExists {
                            already_exists_error(vec![target.path.display().to_string()])
                        } else {
                            io_error(&target.path, &error)
                        }
                    })?;
                file.write_all(&target.bytes)
                    .map_err(|error| io_error(&target.path, &error))?;
                Ok(())
            }
            State::Upgrade(expected_legacy) => {
                let mut file = fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&target.path)
                    .map_err(|error| io_error(&target.path, &error))?;
                rewrite_verified_upgrade(&mut file, &target.path, expected_legacy, &target.bytes)
            }
            State::Differs => Err(already_exists_error(vec![
                target.path.display().to_string(),
            ])),
        }
    }
}

fn export(
    dir: &str,
    skills: &[LoadedSkill],
    only: Option<&str>,
    force: bool,
) -> Result<Value, CommandError> {
    let selected: Vec<&LoadedSkill> = skills
        .iter()
        .filter(|skill| only.is_none_or(|name| skill.name == name))
        .collect();
    if let Some(name) = only
        && selected.is_empty()
    {
        let known: Vec<&str> = skills.iter().map(|skill| skill.name.as_str()).collect();
        return Err(CommandError::new(
            afd::error_codes::NOT_FOUND,
            format!("There is no skill named `{name}`"),
        )
        .with_suggestion(if known.is_empty() {
            "No skill is available; enable a plugin that ships one or leave [skills] host enabled."
                .to_owned()
        } else {
            format!("Name one of: {}.", known.join(", "))
        })
        .with_retryable(false));
    }
    let root = PathBuf::from(dir);
    let abs_root = std::path::absolute(&root).unwrap_or_else(|_| root.clone());

    #[cfg(unix)]
    let mut root_fd = platform::walk_root(&abs_root, false)?;
    #[cfg(not(unix))]
    platform::check_ancestors(&abs_root)?;

    let mut targets = Vec::new();
    for skill in &selected {
        let mut files: Vec<(String, Vec<u8>)> = skill
            .files
            .iter()
            .map(|file| (file.path.clone(), file.bytes.clone()))
            .collect();
        files.push((ORIGIN_FILE.to_owned(), origin_file(skill)));
        let legacy_origin = legacy_plugin_origin_file(skill);
        for (relative, bytes) in files {
            let path = root.join(&skill.name).join(&relative);
            #[cfg(unix)]
            let state = platform::inspect_target(
                root_fd.as_ref(),
                &root,
                &skill.name,
                &relative,
                &bytes,
                legacy_origin.as_deref(),
            )?;
            #[cfg(not(unix))]
            let state = platform::inspect_target(
                &root,
                &skill.name,
                &relative,
                &bytes,
                legacy_origin.as_deref(),
            )?;
            targets.push(Target {
                skill: skill.name.clone(),
                relative,
                path,
                bytes,
                state,
            });
        }
    }

    let refused: Vec<String> = targets
        .iter()
        .filter(|target| target.state == State::Differs)
        .map(|target| target.path.display().to_string())
        .collect();
    if !refused.is_empty() && !force {
        return Err(already_exists_error(refused));
    }

    let mut written: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut unchanged: HashMap<&str, usize> = HashMap::new();
    for target in &targets {
        if target.state == State::Same {
            *unchanged.entry(&target.skill).or_default() += 1;
            continue;
        }
        #[cfg(unix)]
        {
            let anchor = match &root_fd {
                Some(fd) => fd,
                None => {
                    root_fd = platform::walk_root(&abs_root, true)?;
                    root_fd.as_ref().ok_or_else(|| {
                        io_error(&abs_root, &std::io::Error::other("export root unavailable"))
                    })?
                }
            };
            platform::write_target(anchor, &root, target, force)?;
        }
        #[cfg(not(unix))]
        platform::write_target(target, force)?;
        written
            .entry(&target.skill)
            .or_default()
            .push(&target.relative);
    }

    let exported: Vec<Value> = selected
        .iter()
        .map(|skill| match &skill.origin {
            SkillOrigin::Host => json!({
                "name": skill.name,
                "origin": "host",
                "version": skill.version,
                "path": root.join(&skill.name).display().to_string(),
                "written": written.get(skill.name.as_str()).cloned().unwrap_or_default(),
                "unchanged": unchanged.get(skill.name.as_str()).copied().unwrap_or(0),
            }),
            SkillOrigin::Plugin { instance, .. } => json!({
                "name": skill.name,
                "origin": "plugin",
                "instance": instance,
                "version": skill.version,
                "path": root.join(&skill.name).display().to_string(),
                "written": written.get(skill.name.as_str()).cloned().unwrap_or_default(),
                "unchanged": unchanged.get(skill.name.as_str()).copied().unwrap_or(0),
            }),
        })
        .collect();
    Ok(json!({ "dir": dir, "skills": exported }))
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        let Some(dir) = input
            .get("dir")
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
        else {
            return failure(invalid(
                "dir is required".to_owned(),
                "Pass dir=<path>: the directory the skills are written to.",
            ));
        };
        let dir = dir.to_owned();
        let only = input
            .get("skill")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let force = input.get("force").and_then(Value::as_bool).unwrap_or(false);
        let loaded = self.loaded.get().cloned().unwrap_or_default();
        match blocking(move || export(&dir, &loaded.skills, only.as_deref(), force)).await {
            Ok(data) => success(data),
            Err(error) => failure(error),
        }
    }
}

/// `skill-export`: writes files, so only the CLI and trusted host code reach it.
pub(crate) fn skill_export(loaded: Arc<OnceLock<Arc<LoadedPlugins>>>) -> Builtin {
    let mut definition = CommandDefinition::new(
        "skill-export",
        "Write the host and loaded plugins' skills to a directory, one subdirectory each, with an origin file; refuses to overwrite a file that differs unless force is true",
        vec![],
        Handler { loaded },
    )
    .with_category("plugins")
    .with_returns(returns_object(
        "dir and skills (name, origin, instance, version, path, the files written, the count unchanged)",
    ))
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    definition.mutation = Some(true);
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "dir": {
                    "type": "string",
                    "description": "The directory to write to; each skill goes to <dir>/<name>/"
                },
                "skill": {
                    "type": "string",
                    "description": "Export only the skill with this name; default: every skill"
                },
                "force": {
                    "type": "boolean",
                    "description": "Overwrite files that differ; default false"
                },
            },
            "required": ["dir"],
            "additionalProperties": false,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_and_upgrade_writes_refuse_concurrent_edits_without_force() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        #[cfg(unix)]
        let abs_root = std::path::absolute(&root).unwrap();
        let skill_dir = root.join("hello-guide");
        fs::create_dir_all(&skill_dir).unwrap();

        // 1. A target planned as `Absent` must not silently overwrite a file created in between.
        let raced_path = skill_dir.join("SKILL.md");
        fs::write(&raced_path, b"created concurrently").unwrap();
        let absent_target = Target {
            skill: "hello-guide".to_owned(),
            relative: "SKILL.md".to_owned(),
            path: raced_path.clone(),
            bytes: b"exported bytes".to_vec(),
            state: State::Absent,
        };
        #[cfg(unix)]
        let anchor = platform::walk_root(&abs_root, false).unwrap().unwrap();
        #[cfg(unix)]
        let err = platform::write_target(&anchor, &root, &absent_target, false).unwrap_err();
        #[cfg(not(unix))]
        let err = platform::write_target(&absent_target, false).unwrap_err();
        assert_eq!(err.code, afd::error_codes::ALREADY_EXISTS);
        assert_eq!(fs::read(&raced_path).unwrap(), b"created concurrently");

        // 2. A target planned as `Upgrade` must re-verify the legacy bytes before replacing.
        let origin_path = skill_dir.join(ORIGIN_FILE);
        fs::write(&origin_path, b"edited concurrently").unwrap();
        let upgrade_target = Target {
            skill: "hello-guide".to_owned(),
            relative: ORIGIN_FILE.to_owned(),
            path: origin_path.clone(),
            bytes: b"new origin".to_vec(),
            state: State::Upgrade(b"legacy origin".to_vec()),
        };
        #[cfg(unix)]
        let err = platform::write_target(&anchor, &root, &upgrade_target, false).unwrap_err();
        #[cfg(not(unix))]
        let err = platform::write_target(&upgrade_target, false).unwrap_err();
        assert_eq!(err.code, afd::error_codes::ALREADY_EXISTS);
        assert_eq!(fs::read(&origin_path).unwrap(), b"edited concurrently");

        // 3. When the legacy bytes still match, the upgrade succeeds cleanly.
        fs::write(&origin_path, b"legacy origin").unwrap();
        #[cfg(unix)]
        platform::write_target(&anchor, &root, &upgrade_target, false).unwrap();
        #[cfg(not(unix))]
        platform::write_target(&upgrade_target, false).unwrap();
        assert_eq!(fs::read(&origin_path).unwrap(), b"new origin");

        // 4. Relative `..` components in `dir` (such as `<child>/../out`) walk cleanly without
        // bypassing symlink checks on intermediate segments.
        let nested = root.join("nested");
        fs::create_dir_all(&nested).unwrap();
        let dotdot = nested.join("../sibling-out");
        let abs_dotdot = std::path::absolute(&dotdot).unwrap();
        #[cfg(unix)]
        {
            assert!(platform::walk_root(&abs_dotdot, false).unwrap().is_none());
            let created = platform::walk_root(&abs_dotdot, true).unwrap().unwrap();
            let sibling_target = Target {
                skill: "hello-guide".to_owned(),
                relative: "SKILL.md".to_owned(),
                path: dotdot.join("hello-guide/SKILL.md"),
                bytes: b"via dotdot".to_vec(),
                state: State::Absent,
            };
            platform::write_target(&created, &dotdot, &sibling_target, false).unwrap();
            assert_eq!(
                fs::read(root.join("sibling-out/hello-guide/SKILL.md")).unwrap(),
                b"via dotdot"
            );
        }
        #[cfg(not(unix))]
        platform::check_ancestors(&abs_dotdot).unwrap();
    }
}
