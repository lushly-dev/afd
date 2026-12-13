//! Generated guide reference pages (phase 7 specification, section 7.4).
//!
//! Development-only (`testkit` feature): renders `manifest.md`, `grants.md` and `errors.md` from
//! the host binary's schema, grant tables and error-code constants so the committed reference
//! pages under `endpoints/umbel/docs/guides/reference/` cannot drift from the binary.

mod errors;
mod grants;
mod manifest;

use std::fs;
use std::path::Path;

use afd::CommandError;

pub use errors::render as render_errors;
pub use grants::render as render_grants;
pub use manifest::render as render_manifest;

/// Generated reference filenames in deterministic order.
pub const FILES: &[&str] = &["manifest.md", "grants.md", "errors.md"];

/// Render all three reference pages as `(filename, markdown)` pairs.
#[must_use]
pub fn render_all() -> Vec<(&'static str, String)> {
    vec![
        ("manifest.md", render_manifest()),
        ("grants.md", render_grants()),
        ("errors.md", render_errors()),
    ]
}

/// Write `manifest.md`, `grants.md` and `errors.md` into `dir`, creating `dir` if needed.
///
/// # Errors
/// Returns `INTERNAL_ERROR` if creating `dir` or writing any reference file fails.
pub fn write_all(dir: &Path) -> Result<Vec<&'static str>, CommandError> {
    fs::create_dir_all(dir).map_err(|error| {
        CommandError::new(
            afd::error_codes::INTERNAL_ERROR,
            format!("cannot create {}: {error}", dir.display()),
        )
        .with_suggestion("Check that the target directory path is writable.")
        .with_retryable(false)
    })?;
    let mut written = Vec::with_capacity(FILES.len());
    for (name, content) in render_all() {
        let path = dir.join(name);
        fs::write(&path, content).map_err(|error| {
            CommandError::new(
                afd::error_codes::INTERNAL_ERROR,
                format!("cannot write {}: {error}", path.display()),
            )
            .with_suggestion("Check that the target directory is writable and has room.")
            .with_retryable(false)
        })?;
        written.push(name);
    }
    Ok(written)
}

#[cfg(feature = "cli")]
struct Handler;

#[cfg(feature = "cli")]
#[async_trait::async_trait]
impl afd::CommandHandler for Handler {
    async fn execute(
        &self,
        input: serde_json::Value,
        _context: afd::CommandContext,
    ) -> afd::CommandResult<serde_json::Value> {
        let Some(dir) = input
            .get("dir")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            return afd::failure(
                CommandError::new(
                    afd::error_codes::VALIDATION_ERROR,
                    "dir is required".to_owned(),
                )
                .with_suggestion(
                    "Pass dir=<path>: the directory where manifest.md, grants.md and errors.md are written.",
                )
                .with_retryable(false),
            );
        };
        let target = std::path::PathBuf::from(dir);
        let dir_display = target.display().to_string();
        match tokio::task::spawn_blocking(move || write_all(&target)).await {
            Ok(Ok(files)) => afd::success(serde_json::json!({
                "dir": dir_display,
                "files": files,
            })),
            Ok(Err(error)) => afd::failure(error),
            Err(error) => afd::failure(
                CommandError::new(
                    afd::error_codes::INTERNAL_ERROR,
                    format!("guide-reference worker failed: {error}"),
                )
                .with_suggestion("Run `umbel guide reference dir=<path>` again.")
                .with_retryable(false),
            ),
        }
    }
}

/// `guide-reference`: CLI-only development generator behind `testkit` (spec section 7.4).
#[cfg(feature = "cli")]
pub(crate) fn command() -> crate::commands::Builtin {
    let mut definition = afd::CommandDefinition::new(
        "guide-reference",
        "Write generated manifest.md, grants.md and errors.md reference pages from the binary's tables",
        vec![],
        Handler,
    )
    .with_category("guide")
    .with_returns(crate::commands::returns_object(
        "dir and files written (manifest.md, grants.md, errors.md)",
    ))
    .with_expose(
        afd::ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    definition.mutation = Some(true);
    crate::commands::Builtin {
        definition,
        schema: serde_json::json!({
            "type": "object",
            "properties": {
                "dir": {
                    "type": "string",
                    "description": "Target directory for manifest.md, grants.md and errors.md"
                }
            },
            "required": ["dir"],
            "additionalProperties": false
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_all_produces_three_non_empty_pages_with_reader_lines() {
        let pages = render_all();
        assert_eq!(pages.len(), 3);
        for (name, body) in &pages {
            assert!(!body.is_empty(), "{name} is empty");
            let first_non_heading = body
                .lines()
                .find(|line| line.starts_with("Reader:"))
                .unwrap_or_else(|| panic!("{name} is missing a Reader: line"));
            assert!(
                first_non_heading.contains("Author") || first_non_heading.contains("Deployer"),
                "{name}: {first_non_heading}"
            );
        }
    }
}
