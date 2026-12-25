//! Terminal Gmail OAuth Desktop app sign-in helper for `mail-account-add`
//! (the specification's section 5.5 and section 13).

use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use crate::PROGRAM;
use crate::cli::Person;
use crate::provider::gmail::{GmailEndpoint, OAuthClientConfig, run_loopback_sign_in};

/// Runs the terminal Gmail OAuth sign-in flow (or accepts a scripted
/// credential from `person` in tests). Returns `Ok(Some(json))` on success,
/// `Ok(None)` when an error was already reported to `err`.
///
/// # Errors
/// Returns an error only when writing to `err` or reading from `person` fails.
pub(crate) fn obtain_gmail_secret(
    person: &mut dyn Person,
    address: &str,
    gmail_endpoint: Option<&GmailEndpoint>,
    runtime: &tokio::runtime::Runtime,
    err: &mut dyn Write,
) -> std::io::Result<Option<String>> {
    if let Some(provided) = person.gmail_sign_in(address)? {
        return Ok(Some(provided));
    }
    let Some(endpoint) = gmail_endpoint else {
        writeln!(
            err,
            "{PROGRAM}: no `gmail` test endpoint is configured in LOAM_MAIL_TEST_ENDPOINTS. Nothing was done."
        )?;
        return Ok(None);
    };
    let Some(client_path) = default_gmail_client_path() else {
        writeln!(
            err,
            "{PROGRAM}: no Gmail OAuth client file found; set LOAM_MAIL_GMAIL_CLIENT or place it at ~/.config/loam-mail/gmail-client.json. Nothing was done."
        )?;
        return Ok(None);
    };
    let client_res = match endpoint {
        GmailEndpoint::Google => OAuthClientConfig::from_google_file(&client_path),
        GmailEndpoint::Loopback(addr) => OAuthClientConfig::from_loopback_file(&client_path, *addr),
    };
    let client = match client_res {
        Ok(client) => client,
        Err(problem) => {
            writeln!(err, "{PROGRAM}: {problem}. Nothing was done.")?;
            return Ok(None);
        }
    };
    let cred = runtime.block_on(run_loopback_sign_in(
        endpoint,
        &client,
        Some(address),
        Duration::from_secs(300),
        |url| {
            let _ = writeln!(
                err,
                "Opening the browser to sign in. If it does not open, visit:\n{url}"
            );
            open_system_browser(url);
        },
    ));
    match cred {
        Ok(cred) => match serde_json::to_string(&cred) {
            Ok(json) => Ok(Some(json)),
            Err(_) => {
                writeln!(
                    err,
                    "{PROGRAM}: could not store Gmail sign-in. Nothing was done."
                )?;
                Ok(None)
            }
        },
        Err(error) => {
            writeln!(err, "{PROGRAM}: {error}. Nothing was done.")?;
            Ok(None)
        }
    }
}

/// Default location of the Desktop app OAuth client JSON file:
/// `LOAM_MAIL_GMAIL_CLIENT` if set, otherwise `~/.config/loam-mail/gmail-client.json`.
fn default_gmail_client_path() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("LOAM_MAIL_GMAIL_CLIENT")
        && !explicit.is_empty()
    {
        return Some(PathBuf::from(explicit));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let path = PathBuf::from(home)
        .join(".config")
        .join("loam-mail")
        .join("gmail-client.json");
    path.is_file().then_some(path)
}

/// Best-effort launch of the system browser for OAuth sign-in.
fn open_system_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn();
}

/// Reads a line from standard input with the terminal's echo off, and puts
/// the echo back on every path the program itself takes.
#[cfg(unix)]
pub(crate) fn read_without_echo() -> std::io::Result<String> {
    use rustix::termios::{LocalModes, OptionalActions, tcgetattr, tcsetattr};
    let stdin = std::io::stdin();
    let before = tcgetattr(&stdin)?;
    let mut quiet = before.clone();
    quiet.local_modes.remove(LocalModes::ECHO);
    tcsetattr(&stdin, OptionalActions::Now, &quiet)?;
    let mut line = String::new();
    let read = stdin.read_line(&mut line);
    tcsetattr(&stdin, OptionalActions::Now, &before)?;
    read?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

/// Reads a line from standard input with the console's echo off, and puts the
/// echo back, also when Ctrl-C ends the program.
#[cfg(windows)]
pub(crate) fn read_without_echo() -> std::io::Result<String> {
    let line = loam_mail_windows::read_line_hidden().map_err(|error| match error.kind() {
        std::io::ErrorKind::Unsupported => std::io::Error::other(
            "this window cannot hide a password; use PowerShell or Command Prompt in Windows Terminal",
        ),
        _ => error,
    })?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

/// Without a way to turn the echo off, no secret is read.
#[cfg(not(any(unix, windows)))]
pub(crate) fn read_without_echo() -> std::io::Result<String> {
    Err(std::io::Error::other(
        "this platform's terminal cannot hide a password yet",
    ))
}

/// Writes the help text: what the program is, how to call it, and the commands
/// the registry exposes to the command line.
pub(crate) fn write_help(
    registry: &afd::CommandRegistry,
    out: &mut dyn Write,
) -> std::io::Result<()> {
    writeln!(
        out,
        "{PROGRAM}: your mail on this machine, as AFD commands."
    )?;
    writeln!(out)?;
    writeln!(out, "Usage:")?;
    writeln!(out, "  {PROGRAM} help                 Show this text")?;
    writeln!(out, "  {PROGRAM} version              Show the version")?;
    writeln!(
        out,
        "  {PROGRAM} <command> [input]    Run a command; the input is a JSON object"
    )?;
    writeln!(
        out,
        "  {PROGRAM} serve [--port N]     Serve on 127.0.0.1: MCP for agents, and the commands run here"
    )?;
    writeln!(
        out,
        "  {PROGRAM} mcp                  Serve MCP on standard input and output"
    )?;
    #[cfg(feature = "test-doubles")]
    writeln!(
        out,
        "  {PROGRAM} test-world --seed <name> --home <dir> --out <dir>  Run scripted servers for tests"
    )?;
    writeln!(out)?;
    let mut commands: Vec<_> = registry
        .list()
        .into_iter()
        .filter(|command| command.expose.cli)
        .collect();
    commands.sort_by(|a, b| a.name.cmp(&b.name));
    if commands.is_empty() {
        writeln!(out, "Commands: none.")?;
    } else {
        writeln!(out, "Commands:")?;
        let width = commands.iter().map(|c| c.name.len()).max().unwrap_or(0);
        for command in commands {
            writeln!(out, "  {:width$}  {}", command.name, command.description)?;
        }
    }
    Ok(())
}
