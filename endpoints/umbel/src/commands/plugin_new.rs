//! `plugin-new`: write a plugin skeleton from the templates embedded in the binary
//! (specification section 10.2).
//!
//! It refuses a directory that is not empty and writes nothing outside the directory it was
//! given. The files are the templates', never the workspace's.

use super::{Builtin, blocking, returns_object, validation_error};
use crate::plugins::{PluginKind, domain_problem};
use crate::templates::{self, Variables};
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure, success,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

const KINDS: &[&str] = &["compiled", "component", "mounted", "pack"];

struct Handler {
    release_tag: String,
    cwd: Option<PathBuf>,
}

fn io_error(path: &Path, error: &std::io::Error) -> CommandError {
    CommandError::new(
        afd::error_codes::INTERNAL_ERROR,
        format!("cannot write {}: {error}", path.display()),
    )
    .with_suggestion("Check that the directory is writable and has room.")
    .with_retryable(false)
}

/// Inline TOML dependency tables written into a scaffold's `Cargo.toml` files: path dependencies
/// into a checkout when `umbel_path` is given, else git dependencies pinned to `release_tag`
/// (phase 7 specification, section 5.3).
struct Dependencies {
    umbel_sdk: String,
    umbel_sdk_testing: String,
    umbel_sdk_mounted: String,
    umbel_testkit: String,
    umbel_host: String,
}

fn dependencies(umbel_path: Option<&Path>, release_tag: &str) -> Dependencies {
    let quoted = |text: String| toml::Value::String(text).to_string();
    match umbel_path {
        Some(root) => {
            let sdk = quoted(root.join("sdk").display().to_string());
            let umbel = quoted(root.display().to_string());
            Dependencies {
                umbel_sdk: format!("{{ path = {sdk} }}"),
                umbel_sdk_testing: format!("{{ path = {sdk}, features = [\"testing\"] }}"),
                umbel_sdk_mounted: format!("{{ path = {sdk}, features = [\"mounted\"] }}"),
                umbel_testkit: format!(
                    "{{ path = {umbel}, default-features = false, features = [\"testkit\"] }}"
                ),
                umbel_host: format!(
                    "{{ path = {umbel}, default-features = false, features = [\"cli\", \"store-embedded\", \"component\", \"mounted\"] }}"
                ),
            }
        }
        None => {
            let tag = quoted(release_tag.to_owned());
            Dependencies {
                umbel_sdk: format!(
                    "{{ git = \"https://github.com/lushly-dev/afd\", tag = {tag} }}"
                ),
                umbel_sdk_testing: format!(
                    "{{ git = \"https://github.com/lushly-dev/afd\", tag = {tag}, features = [\"testing\"] }}"
                ),
                umbel_sdk_mounted: format!(
                    "{{ git = \"https://github.com/lushly-dev/afd\", tag = {tag}, features = [\"mounted\"] }}"
                ),
                umbel_testkit: format!(
                    "{{ git = \"https://github.com/lushly-dev/afd\", tag = {tag}, default-features = false, features = [\"testkit\"] }}"
                ),
                umbel_host: format!(
                    "{{ git = \"https://github.com/lushly-dev/afd\", tag = {tag}, default-features = false, features = [\"cli\", \"store-embedded\", \"component\", \"mounted\"] }}"
                ),
            }
        }
    }
}

/// Resolve a caller-provided `umbel_path` against `cwd` so relative paths work regardless of
/// where `dir` places the scaffold (and across both `Cargo.toml` and `host/Cargo.toml`).
fn resolve_umbel_path(raw: &str, cwd: Option<&Path>) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    let joined = match cwd {
        Some(base) => base.join(path),
        None => std::env::current_dir()
            .map(|base| base.join(path))
            .unwrap_or_else(|_| path.to_path_buf()),
    };
    std::path::absolute(&joined).unwrap_or(joined)
}

/// Quote a path argument for sequential shell copy-paste when it contains spaces or shell
/// metacharacters.
fn quote_arg(text: &str) -> String {
    let safe = !text.is_empty()
        && text.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(c, '/' | '.' | '-' | '_' | ':')
                || (cfg!(windows) && c == '\\')
        });
    if safe {
        text.to_owned()
    } else if cfg!(windows) {
        format!("'{}'", text.replace('\'', "''"))
    } else {
        format!("'{}'", text.replace('\'', "'\\''"))
    }
}

/// Refuse a directory that exists and holds anything.
fn check_target(dir: &Path) -> Result<(), CommandError> {
    match fs::symlink_metadata(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error(dir, &error)),
        Ok(meta) if meta.is_dir() => {
            let mut entries = fs::read_dir(dir).map_err(|error| io_error(dir, &error))?;
            if entries.next().is_some() {
                return Err(CommandError::new(
                    afd::error_codes::ALREADY_EXISTS,
                    format!(
                        "{} is not empty; plugin-new writes only into a new or empty directory",
                        dir.display()
                    ),
                )
                .with_suggestion("Choose another dir, or empty this one first.")
                .with_retryable(false));
            }
            Ok(())
        }
        Ok(_) => Err(CommandError::new(
            afd::error_codes::ALREADY_EXISTS,
            format!("{} exists and is not a directory", dir.display()),
        )
        .with_suggestion("Choose another dir.")
        .with_retryable(false)),
    }
}

fn scaffold(
    kind: PluginKind,
    id: &str,
    dir: &Path,
    umbel_path: Option<&Path>,
    release_tag: &str,
) -> Result<Vec<String>, CommandError> {
    check_target(dir)?;
    let deps = dependencies(umbel_path, release_tag);
    let files = templates::render(
        kind,
        &Variables {
            id: id.to_owned(),
            release_tag: release_tag.to_owned(),
            umbel_sdk: deps.umbel_sdk,
            umbel_sdk_testing: deps.umbel_sdk_testing,
            umbel_sdk_mounted: deps.umbel_sdk_mounted,
            umbel_testkit: deps.umbel_testkit,
            umbel_host: deps.umbel_host,
        },
    );
    fs::create_dir_all(dir).map_err(|error| io_error(dir, &error))?;
    let mut written = Vec::new();
    for file in files {
        let path = dir.join(&file.path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| io_error(parent, &error))?;
        }
        // `create_new` never writes through a file or a link that appeared meanwhile.
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| io_error(&path, &error))?;
        out.write_all(file.content.as_bytes())
            .map_err(|error| io_error(&path, &error))?;
        written.push(file.path);
    }
    Ok(written)
}

fn next_steps(kind: PluginKind, id: &str, dir: &Path) -> Vec<String> {
    let quoted_dir = quote_arg(&dir.display().to_string());
    let exe = std::env::consts::EXE_SUFFIX;
    match kind {
        PluginKind::Compiled => vec![
            format!("cd {quoted_dir}"),
            "cargo test".to_owned(),
            format!("cargo build --release -p umbel-{id}"),
            format!("./target/release/umbel-{id}{exe} plugin check path=."),
        ],
        PluginKind::Component => vec![
            format!("cd {quoted_dir}"),
            "cargo test".to_owned(),
            "cargo build --release --target wasm32-wasip2 --features component".to_owned(),
            format!(
                "Copy target/wasm32-wasip2/release/umbel_plugin_{id}.wasm to {id}.wasm, then run: umbel plugin check path=."
            ),
        ],
        PluginKind::Mounted => vec![
            format!("cd {quoted_dir}"),
            "cargo test".to_owned(),
            "cargo build --release".to_owned(),
            format!(
                "Copy target/release/{id}-mcp{exe} to bin/{id}-mcp{exe}, then run: umbel plugin check path=. spawn=true"
            ),
        ],
        PluginKind::Pack => vec![format!("umbel plugin check path={quoted_dir}")],
    }
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        let kind = input
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some(kind) = PluginKind::parse(kind) else {
            return failure(validation_error(
                format!("kind must be one of {}", KINDS.join(", ")),
                "Pass kind=compiled, component, mounted or pack.",
            ));
        };
        let id = input.get("id").and_then(Value::as_str).unwrap_or_default();
        if let Some(problem) = domain_problem(id) {
            return failure(validation_error(
                format!("id `{id}` {problem}"),
                "Pass id=<name>: lowercase letters and digits, starting with a letter, 32 at most, and not a host domain or a CLI verb.",
            ));
        }
        if let Err(problem) = afd::validate_command_name(&format!("{id}-hello")) {
            return failure(validation_error(
                format!("id `{id}` does not make a command name: {problem}"),
                "Pass an id whose `<id>-hello` is a valid command name.",
            ));
        }
        let requested = input
            .get("dir")
            .and_then(Value::as_str)
            .filter(|dir| !dir.is_empty())
            .map_or_else(|| PathBuf::from(id), PathBuf::from);
        let target = if requested.is_relative() {
            self.cwd
                .as_deref()
                .map_or_else(|| requested.clone(), |base| base.join(&requested))
        } else {
            requested.clone()
        };
        let umbel_path = input
            .get("umbel_path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(|raw| resolve_umbel_path(raw, self.cwd.as_deref()));
        let id = id.to_owned();
        let id_for_steps = id.clone();
        let release_tag = self.release_tag.clone();
        match blocking(move || scaffold(kind, &id, &target, umbel_path.as_deref(), &release_tag))
            .await
        {
            Ok(written) => success(json!({
                "kind": kind.as_str(),
                "id": input.get("id"),
                "dir": requested.display().to_string(),
                "files": written,
                "next": next_steps(kind, &id_for_steps, &requested),
            })),
            Err(error) => failure(error),
        }
    }
}

/// `plugin-new`: writes files, so only the CLI and trusted host code reach it.
pub(crate) fn plugin_new(release_tag: String, cwd: Option<PathBuf>) -> Builtin {
    let mut definition = CommandDefinition::new(
        "plugin-new",
        "Write a plugin skeleton for a kind (compiled, component, mounted or pack) from the templates in this binary; refuses a directory that is not empty",
        vec![],
        Handler { release_tag, cwd },
    )
    .with_category("plugins")
    .with_returns(returns_object(
        "kind, id, dir, the files written (relative to dir) and the next steps",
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
                "kind": {
                    "type": "string",
                    "enum": KINDS,
                    "description": "How the plugin's code runs: compiled (a Rust crate linked into the host), component (a WebAssembly component), mounted (an external MCP server) or pack (content only)"
                },
                "id": {
                    "type": "string",
                    "maxLength": 32,
                    "description": "The plugin id and its first command segment: lowercase letters and digits, starting with a letter (the handler enforces the pattern)"
                },
                "dir": {
                    "type": "string",
                    "description": "The directory to write; relative to the working directory; default: ./<id>"
                },
                "umbel_path": {
                    "type": "string",
                    "description": "A checkout of endpoints/umbel (resolved against the working directory when relative) that a compiled, component or mounted crate depends on by path; default: the repository, pinned to this binary's release tag"
                },
            },
            "required": ["kind", "id"],
            "additionalProperties": false,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_umbel_path_resolves_against_caller_cwd_for_both_manifests() {
        let base = tempfile::tempdir().unwrap();
        let resolved = resolve_umbel_path("endpoints/umbel", Some(base.path()));
        assert!(resolved.is_absolute());
        assert_eq!(resolved, base.path().join("endpoints/umbel"));
        let deps = dependencies(Some(&resolved), "umbel-v0.1.0-preview.0");
        assert!(deps.umbel_sdk.contains("endpoints"));
        assert!(deps.umbel_host.contains("endpoints"));
        assert_eq!(
            deps.umbel_host
                .parse::<toml::Value>()
                .unwrap()
                .get("path")
                .and_then(toml::Value::as_str),
            Some(resolved.to_str().unwrap())
        );
    }

    #[test]
    fn windows_style_path_quotes_cleanly_as_toml() {
        let deps = dependencies(
            Some(Path::new(r"C:\src\afd\endpoints\umbel")),
            "umbel-v0.1.0",
        );
        let parsed: toml::Value = deps.umbel_sdk.parse().unwrap();
        assert!(parsed.get("path").and_then(toml::Value::as_str).is_some());
    }

    #[test]
    fn next_steps_quote_spaces_once_and_stay_relative() {
        let steps = next_steps(PluginKind::Compiled, "notes", Path::new("My Notes"));
        assert!(steps[0].starts_with("cd "));
        assert!(
            steps[0].contains("'My Notes'"),
            "expected quoted dir in {}",
            steps[0]
        );
        assert!(
            steps.iter().skip(1).all(|step| !step.starts_with("cd ")),
            "subsequent steps must not repeat cd: {steps:?}"
        );
        assert_eq!(quote_arg("~notes"), "'~notes'");
        if !cfg!(windows) {
            assert_eq!(quote_arg(r"dir\name"), r"'dir\name'");
        }
    }
}
