//! `loam-desktop plugin <inspect|install|list|status|upgrade|uninstall|rotate-token|retry-revocation>`
//! CLI parity surface (phase 5 no-terminal amendment, section 10).
//!
//! Dispatched from `main.rs` before Tauri/single-instance starts (with `attach_console()` on
//! Windows), driving the exact same Rust core in [`crate::plugins`] that step 9d's `host-setup`
//! IPC commands call.
use crate::connection;
use crate::keychain;
use crate::materialize::SHELL_BUILD_ID;
use crate::plugins::{
    PendingInstallStore, PluginHost, PluginInstallProposalV1, ServiceAction, caller_text, cancel,
    command_text, confirm, defaults_text, inspect, list_installed, policy_changes, preview_keys,
    retry_revocation, rotate_token, service_action, uninstall,
};
use crate::plugins_error::PluginError;
use crate::plugins_policy::views_text;
use serde_json::json;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};

/// Entry point for `loam-desktop plugin ...`. Returns the process exit code.
pub fn run(args: &[String]) -> i32 {
    let Some(data) = connection::data_directory() else {
        eprintln!("loam-desktop plugin: could not resolve Loam app data directory");
        return 1;
    };
    let custom = keychain::custom_data_dir();
    let host = PluginHost::new(&data, custom.as_deref(), SHELL_BUILD_ID);
    run_with_host(&host, args)
}

/// Testable entry point executing `loam-desktop plugin <args>` against an explicit [`PluginHost`].
pub fn run_with_host(host: &PluginHost<'_>, args: &[String]) -> i32 {
    let mut json_out = false;
    let mut yes = false;
    let mut allow_file_fallback = false;
    let mut positional: Vec<&str> = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--json" => json_out = true,
            "--yes" | "-y" => yes = true,
            "--allow-file-fallback" => allow_file_fallback = true,
            other if other.starts_with('-') => {
                eprintln!("loam-desktop plugin: unknown option `{other}`");
                print_usage();
                return 2;
            }
            other => positional.push(other),
        }
    }

    match positional.as_slice() {
        ["inspect", bundle] => cmd_inspect(host, Path::new(bundle), json_out),
        ["install", bundle] => cmd_install(
            host,
            Path::new(bundle),
            false,
            yes,
            allow_file_fallback,
            json_out,
        ),
        ["upgrade", bundle] => cmd_install(
            host,
            Path::new(bundle),
            true,
            yes,
            allow_file_fallback,
            json_out,
        ),
        ["list"] => cmd_list(host, json_out),
        ["status"] => cmd_list(host, json_out),
        ["status", id] => cmd_status_one(host, id, json_out),
        ["uninstall", id] => cmd_uninstall(host, id, yes, json_out),
        ["rotate-token", id] => cmd_rotate_token(host, id, json_out),
        ["retry-revocation", token_id] => cmd_retry_revocation(host, token_id, json_out),
        _ => {
            print_usage();
            2
        }
    }
}

fn print_usage() {
    eprintln!(
        "Usage: loam-desktop plugin <subcommand> [options]\n\
         Subcommands:\n\
           inspect <bundle> [--json]\n\
           install <bundle> [--yes] [--allow-file-fallback] [--json]\n\
           upgrade <bundle> [--yes] [--allow-file-fallback] [--json]\n\
           list [--json]\n\
           status [<id>] [--json]\n\
           uninstall <id> [--yes] [--json]\n\
           rotate-token <id> [--json]\n\
           retry-revocation <token-id> [--json]"
    );
}

fn emit_error(err: &PluginError, json_out: bool) -> i32 {
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "ok": false, "error": err }))
                .expect("error serializes")
        );
    } else {
        eprintln!("loam-desktop plugin: {err}");
    }
    1
}

fn emit_cancelled(json_out: bool, detail: &str) -> i32 {
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "ok": false,
                "error": {
                    "code": "PLUGIN_CANCELLED",
                    "suggestion": detail,
                }
            }))
            .expect("cancel error serializes")
        );
    } else {
        eprintln!("loam-desktop plugin: cancelled ({detail})");
    }
    1
}

fn emit_ok<T: serde::Serialize>(data: &T, json_out: bool, human: impl FnOnce()) -> i32 {
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "ok": true, "data": data }))
                .expect("result serializes")
        );
    } else {
        human();
    }
    0
}

/// 7.2's notice for `engine.mount.views = true` (D169), in Loam's own fixed words.
pub const VIEWS_NOTICE: &str = "This engine's own pages may open inside Loam, in a sandbox that can read its own pages but cannot run its commands.";

/// The notice for `account` in `engine.mount.caller_identity` (#5639), in Loam's own fixed words.
pub const ACCOUNT_NOTICE: &str = "The engine gets the same private ID each time this account uses it, so it can keep records for the account. An agent working for you uses your ID. The ID does not contain your name or email address, and another engine gets a different one. The engine is also told when no one is signed in.";

/// An upgrade's policy changes, in Loam's own words (7.2; #2965). `host-setup` shows the same words.
pub const POLICY_CHANGES: &str = "Changes from the installed version:";
pub const POLICY_UNCHANGED: &str = "The engine's policy is unchanged from the installed version.";
pub const NO_PREVIOUS_ENGINE: &str = "The installed version has no engine: this upgrade adds one.";
pub const ENGINE_REMOVED: &str =
    "This upgrade removes the installed version's engine and its service.";

/// The consent text the CLI prints for `proposal`, in Loam's own words (amendment 7.2).
fn proposal_text(proposal: &PluginInstallProposalV1) -> String {
    let mut out = String::new();
    macro_rules! say {
        ($($line:tt)*) => {{
            out.push_str(&format!($($line)*));
            out.push('\n');
        }};
    }
    say!(
        "Plugin: {} ({}) v{} [{}]",
        proposal.title,
        proposal.plugin_id,
        proposal.version,
        proposal.kind
    );
    say!("Description: {}", proposal.description);
    if let Some(license) = &proposal.license {
        say!("License: {license}");
    }
    if let Some(homepage) = &proposal.homepage {
        say!("Homepage: {homepage}");
    }
    say!("Bundle SHA-256: {}", proposal.bundle_sha256);
    if let Some(prev) = &proposal.previous {
        say!("Upgrading from: v{} ({})", prev.version, prev.bundle_sha256);
    }
    for app in &proposal.apps {
        let grants = if app.grants.is_empty() {
            "none".to_owned()
        } else {
            app.grants.join(", ")
        };
        say!(
            "  App: {} ({}) [{}] — grants: {}",
            app.title,
            app.id,
            app.kind,
            grants
        );
        if app.is_native {
            say!("    WARNING: Native app runs with full shell trust — not sandboxed.");
        }
    }
    if let Some(engine) = &proposal.engine {
        say!(
            "  Engine: {} ({}, target {})",
            engine.id,
            engine.artifact_name,
            engine.target
        );
        say!("  Engine SHA-256: {}", engine.engine_sha256);
        say!(
            "  Launch: {} serve --port <chosen at install> (login auto-start)",
            engine.artifact_name
        );
        let policy = &engine.mount;
        say!(
            "  Policy: auth={}, labels={}, approvals={}",
            policy.auth_mode,
            policy.labels,
            policy.approvals
        );
        if policy.views {
            say!("  {VIEWS_NOTICE}");
        }
        say!("  Background tasks: {}", views_text(policy.tasks));
        say!(
            "  Account and app: {}",
            caller_text(&policy.caller_identity)
        );
        if policy.caller_identity.iter().any(|each| each == "account") {
            say!("  {ACCOUNT_NOTICE}");
        }
        say!(
            "  Commands it does not list: {}",
            defaults_text(&policy.expose)
        );
        for command in &policy.commands {
            say!(
                "  Command {}: {}",
                command.name,
                command_text(Some(command))
            );
        }
        for p in &policy.previews {
            say!(
                "    Approval preview: {} → {} ({})",
                p.command,
                p.preview_command,
                preview_keys(p)
            );
        }
        // 7.2 on an upgrade: each change to the installed version's policy, previous → new (#2965).
        if let Some(prev) = &proposal.previous {
            match &prev.mount {
                None => say!("  {NO_PREVIOUS_ENGINE}"),
                Some(previous) => {
                    let changes = policy_changes(previous, policy);
                    if changes.is_empty() {
                        say!("  {POLICY_UNCHANGED}");
                    } else {
                        say!("  {POLICY_CHANGES}");
                        for change in changes {
                            say!("    {}: {} → {}", change.what, change.previous, change.new);
                        }
                    }
                }
            }
        }
    } else if proposal
        .previous
        .as_ref()
        .is_some_and(|prev| prev.mount.is_some())
    {
        say!("  {ENGINE_REMOVED}");
    }
    out
}

fn print_proposal(proposal: &PluginInstallProposalV1) {
    print!("{}", proposal_text(proposal));
}

fn prompt_yes(question: &str) -> bool {
    if !std::io::stdin().is_terminal() {
        return false;
    }
    eprint!("{question} [y/N]: ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

fn resolve_bundle_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn cmd_inspect(host: &PluginHost<'_>, bundle: &Path, json_out: bool) -> i32 {
    let store = PendingInstallStore::new();
    let resolved = resolve_bundle_path(bundle);
    match inspect(host, &resolved, &store) {
        Ok(proposal) => {
            // Inspect-only command: clean up staging immediately before exiting.
            let _ = cancel(&proposal.proposal_id, &store);
            emit_ok(&proposal, json_out, || print_proposal(&proposal))
        }
        Err(err) => emit_error(&err, json_out),
    }
}

fn cmd_install(
    host: &PluginHost<'_>,
    bundle: &Path,
    require_upgrade: bool,
    yes: bool,
    allow_file_fallback: bool,
    json_out: bool,
) -> i32 {
    let store = PendingInstallStore::new();
    let resolved = resolve_bundle_path(bundle);
    let proposal = match inspect(host, &resolved, &store) {
        Ok(p) => p,
        Err(err) => return emit_error(&err, json_out),
    };
    if require_upgrade && proposal.kind != "upgrade" {
        let _ = cancel(&proposal.proposal_id, &store);
        return emit_error(
            &PluginError::from_code(crate::plugins_error::PLUGIN_NOT_FOUND),
            json_out,
        );
    }
    if !yes {
        if json_out {
            let _ = cancel(&proposal.proposal_id, &store);
            return emit_cancelled(true, "pass --yes with --json for non-interactive consent");
        }
        print_proposal(&proposal);
        if !prompt_yes(&format!(
            "Proceed to {} `{}`?",
            proposal.kind, proposal.plugin_id
        )) {
            let _ = cancel(&proposal.proposal_id, &store);
            return emit_cancelled(false, "pass --yes for non-interactive consent");
        }
    }
    match confirm(
        host,
        &proposal.proposal_id,
        &proposal.bundle_sha256,
        allow_file_fallback,
        &store,
    ) {
        Ok(installed) => emit_ok(&installed, json_out, || {
            println!(
                "Installed {} v{} ({})",
                installed.id, installed.version, installed.bundle_sha256
            );
        }),
        Err(err) => emit_error(&err, json_out),
    }
}

fn cmd_list(host: &PluginHost<'_>, json_out: bool) -> i32 {
    match list_installed(host) {
        Ok((plugins, pending_revocations)) => emit_ok(
            &json!({ "plugins": plugins, "pendingRevocations": pending_revocations }),
            json_out,
            || {
                if plugins.is_empty() {
                    println!("No plugins installed.");
                } else {
                    for p in &plugins {
                        if let Some(reason) = &p.unreadable {
                            println!("{} left out: {reason} (bundle {})", p.id, p.bundle_sha256);
                            continue;
                        }
                        match p.engine_port {
                            Some(port) => println!(
                                "{} v{} (port {}, bundle {})",
                                p.id, p.version, port, p.bundle_sha256
                            ),
                            None => {
                                println!(
                                    "{} v{} (pure-app, bundle {})",
                                    p.id, p.version, p.bundle_sha256
                                )
                            }
                        }
                    }
                }
                if !pending_revocations.is_empty() {
                    println!("Pending token revocations:");
                    for r in &pending_revocations {
                        println!(
                            "  {} token={} failed_at={}",
                            r.plugin_id, r.token_id, r.failed_at
                        );
                    }
                }
            },
        ),
        Err(err) => emit_error(&err, json_out),
    }
}

fn cmd_status_one(host: &PluginHost<'_>, id: &str, json_out: bool) -> i32 {
    match service_action(host, id, ServiceAction::Status) {
        Ok(status) => emit_ok(&status, json_out, || {
            println!("{id}: {} (port {})", status.state, status.port);
        }),
        Err(err) => emit_error(&err, json_out),
    }
}

fn cmd_uninstall(host: &PluginHost<'_>, id: &str, yes: bool, json_out: bool) -> i32 {
    if !yes {
        if json_out {
            return emit_cancelled(true, "pass --yes with --json for non-interactive uninstall");
        }
        if !prompt_yes(&format!(
            "Uninstall plugin `{id}`? (Your plugin data directory will be preserved)"
        )) {
            return emit_cancelled(false, "pass --yes for non-interactive uninstall");
        }
    }
    match uninstall(host, id) {
        Ok(res) => emit_ok(&res, json_out, || {
            println!(
                "Uninstalled `{id}` (data preserved: {}, token revoked: {}).",
                res.data_preserved, res.token_revoked
            );
        }),
        Err(err) => emit_error(&err, json_out),
    }
}

fn cmd_rotate_token(host: &PluginHost<'_>, id: &str, json_out: bool) -> i32 {
    match rotate_token(host, id) {
        Ok(res) => emit_ok(&res, json_out, || {
            println!("Rotated token for `{id}` -> new tokenId {}", res.token_id);
        }),
        Err(err) => emit_error(&err, json_out),
    }
}

fn cmd_retry_revocation(host: &PluginHost<'_>, token_id: &str, json_out: bool) -> i32 {
    match retry_revocation(host, token_id) {
        Ok(()) => emit_ok(
            &json!({ "revoked": true, "tokenId": token_id }),
            json_out,
            || {
                println!("Revoked pending token `{token_id}`.");
            },
        ),
        Err(err) => emit_error(&err, json_out),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{
        ProposalCommandPolicy, ProposalEngineSummary, ProposalMountPolicy, ProposalPreviewSummary,
        ProposalPrevious,
    };

    fn policy(views: bool) -> ProposalMountPolicy {
        ProposalMountPolicy {
            auth_mode: "agent".into(),
            labels: "whole".into(),
            approvals: "none".into(),
            views,
            tasks: false,
            caller_identity: Vec::new(),
            expose: vec!["agent".into(), "palette".into()],
            commands: Vec::new(),
            previews: Vec::new(),
            exposed_commands: Vec::new(),
        }
    }

    /// An upgrade of [`proposal`] from an installed version whose policy is `previous` (`None`: no engine).
    fn upgrade(previous: Option<ProposalMountPolicy>, views: bool) -> PluginInstallProposalV1 {
        PluginInstallProposalV1 {
            kind: "upgrade",
            previous: Some(ProposalPrevious {
                version: "0.0.9".into(),
                bundle_sha256: "c".repeat(64),
                engine_sha256: previous.as_ref().map(|_| "b".repeat(64)),
                mount: previous,
            }),
            ..proposal(views)
        }
    }

    fn proposal(views: bool) -> PluginInstallProposalV1 {
        PluginInstallProposalV1 {
            proposal_id: "p".into(),
            kind: "install",
            plugin_id: "mail".into(),
            title: "Mail".into(),
            version: "0.1.0".into(),
            description: "Mail.".into(),
            license: None,
            homepage: None,
            bundle_sha256: "a".repeat(64),
            apps: Vec::new(),
            engine: Some(ProposalEngineSummary {
                id: "loam-mail".into(),
                target: "linux-x64".into(),
                artifact_path: "engines/linux-x64/loam-mail".into(),
                artifact_name: "loam-mail".into(),
                engine_sha256: "b".repeat(64),
                mount_app: "mail".into(),
                mount: policy(views),
            }),
            previous: None,
        }
    }

    #[test]
    fn the_consent_shows_the_views_notice_only_when_the_engine_lets_its_views_render() {
        // Amendment 7.2 (D169): Loam's own words, once, and only for `views = true`.
        assert_eq!(
            proposal_text(&proposal(true)).matches(VIEWS_NOTICE).count(),
            1
        );
        assert!(!proposal_text(&proposal(false)).contains(VIEWS_NOTICE));
        assert!(!proposal_text(&proposal(false)).contains("pages may open inside Loam"));
    }

    #[test]
    fn the_consent_says_who_the_engine_is_told_is_calling_at_install_and_on_an_upgrade() {
        // #5639: before consent, at install and on an update that adds or removes a value.
        assert!(
            proposal_text(&proposal(false)).contains("  Account and app: not told either one\n")
        );
        assert!(!proposal_text(&proposal(false)).contains(ACCOUNT_NOTICE));
        let telling = |mut proposal: PluginInstallProposalV1, named: &[&str]| {
            let mount = &mut proposal.engine.as_mut().expect("an engine").mount;
            mount.caller_identity = named.iter().map(|&each| each.into()).collect();
            proposal_text(&proposal)
        };
        let install = telling(proposal(false), &["account", "calling-app"]);
        assert!(install.contains("  Account and app: told a private ID for the signed-in account, and which app is asking\n"), "{install}");
        assert_eq!(install.matches(ACCOUNT_NOTICE).count(), 1);
        let app = telling(proposal(false), &["calling-app"]);
        assert!(
            app.contains("  Account and app: told which app is asking, but not which account\n")
                && !app.contains(ACCOUNT_NOTICE)
        );
        let added = telling(upgrade(Some(policy(false)), false), &["account"]);
        assert!(
            added.contains(
                "    Account and app: not told either one → told a private ID for the signed-in account, but not which app is asking\n"
            ),
            "{added}"
        );
        let mut told = policy(false);
        told.caller_identity = vec!["account".into()];
        let removed = telling(upgrade(Some(told), false), &[]);
        assert!(
            removed.contains(
                "    Account and app: told a private ID for the signed-in account, but not which app is asking → not told either one\n"
            ),
            "{removed}"
        );
    }

    #[test]
    fn an_upgrade_that_turns_views_on_shows_the_change_and_the_notice() {
        // #2965: a policy-only upgrade that turns views on is consented to knowingly (7.2).
        let text = proposal_text(&upgrade(Some(policy(false)), true));
        assert!(text.contains(POLICY_CHANGES), "{text}");
        assert!(
            text.contains("    Engine pages inside Loam: not allowed → allowed\n"),
            "{text}"
        );
        assert_eq!(text.matches(VIEWS_NOTICE).count(), 1);
    }

    #[test]
    fn an_upgrade_that_turns_views_off_shows_the_change_without_the_notice() {
        let text = proposal_text(&upgrade(Some(policy(true)), false));
        assert!(text.contains(POLICY_CHANGES), "{text}");
        assert!(
            text.contains("    Engine pages inside Loam: allowed → not allowed\n"),
            "{text}"
        );
        assert!(!text.contains(VIEWS_NOTICE));
    }

    #[test]
    fn an_upgrade_says_when_the_policy_is_unchanged_or_the_engine_is_new_or_removed() {
        let same = proposal_text(&upgrade(Some(policy(true)), true));
        assert!(same.contains(POLICY_UNCHANGED) && !same.contains(POLICY_CHANGES));
        let added = proposal_text(&upgrade(None, false));
        assert!(added.contains(NO_PREVIOUS_ENGINE) && !added.contains(POLICY_CHANGES));
        let removed = proposal_text(&PluginInstallProposalV1 {
            engine: None,
            ..upgrade(Some(policy(true)), false)
        });
        assert!(removed.contains(ENGINE_REMOVED) && !removed.contains(VIEWS_NOTICE));
        // An install has nothing to compare.
        let install = proposal_text(&proposal(true));
        assert!(!install.contains(POLICY_CHANGES) && !install.contains(POLICY_UNCHANGED));
    }

    #[test]
    fn the_command_policy_is_shown_in_full_and_its_changes_follow_the_previews() {
        let preview = ProposalPreviewSummary {
            command: "mail-draft-send".into(),
            preview_command: "mail-draft-show".into(),
            input: vec!["draft".into()],
            optional: Vec::new(),
        };
        let mut before = policy(false);
        before.commands = vec![ProposalCommandPolicy {
            name: "mail-draft-send".into(),
            expose: vec!["palette".into()],
            effects: Vec::new(),
            destructive: false,
            preview: Some(preview.clone()),
            task_state: None,
        }];
        before.previews = vec![preview];
        let mut after = before.clone();
        after.commands[0].expose = vec!["apps".into(), "palette".into()];
        let mut proposal = upgrade(Some(before), false);
        proposal.engine.as_mut().expect("an engine").mount = after;
        let text = proposal_text(&proposal);
        assert!(
            text.contains(
                "  Commands it does not list: read-only ones exposed to agent, palette\n"
            ),
            "{text}"
        );
        assert!(
            text.contains("  Command mail-draft-send: exposed to apps, palette; previewed by mail-draft-show (draft)\n"),
            "{text}"
        );
        let preview_at = text.find("Approval preview").expect("the preview line");
        let changes_at = text.find(POLICY_CHANGES).expect("the changes");
        assert!(preview_at < changes_at, "{text}");
        assert!(text.contains("    Command mail-draft-send: exposed to palette; previewed by mail-draft-show (draft) → exposed to apps, palette; previewed by mail-draft-show (draft)\n"), "{text}");
    }
}
