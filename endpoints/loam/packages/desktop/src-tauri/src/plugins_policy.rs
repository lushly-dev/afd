//! The engine policy an install's consent shows, and how an upgrade changes it (phase 5 no-terminal amendment,
//! 4.4 rule 5 and 7.2; #2965). Inspect reads it from the new bundle's manifest and from the installed one's, so
//! `host-setup` and `loam-desktop plugin install` show each change previous → new.
use crate::plugin_manifest::{Approvals, Effect, Engine, Labels};
use serde::{Deserialize, Serialize};

/// Sanitized engine command preview entry shown on consent screens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalPreviewSummary {
    pub command: String,
    pub preview_command: String,
    pub input: Vec<String>,
    /// The keys of `input` a held call may leave out (N6); empty, and left out, when the preview marks none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub optional: Vec<String>,
}

/// A preview's keys as consent reads them: `input` in order, each key a call may leave out marked `optional`.
pub fn preview_keys(p: &ProposalPreviewSummary) -> String {
    p.input
        .iter()
        .map(|key| {
            if p.optional.contains(key) {
                format!("optional {key}")
            } else {
                key.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// One `engine.mount.commands` entry as the kernel reads it (`flagsOf` in `kernel/src/apps/mounted.ts`): a listed
/// command is exposed only where its own `expose` says `true`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalCommandPolicy {
    pub name: String,
    /// The surfaces it is exposed to, of `agent`, `apps` and `palette`, in that order.
    pub expose: Vec<String>,
    /// Its `effects` override, in the manifest's order; empty when it has none.
    pub effects: Vec<String>,
    pub destructive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<ProposalPreviewSummary>,
    /// Read-only command of the same instance that reports work state for a task (`task_state`, Mail F8).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_state: Option<String>,
}

/// What consent shows of an engine's `engine.auth` and `engine.mount`, with 4.4's defaults for what the manifest
/// leaves out. `authMode` is here because 4.4 ties it to `approvals`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalMountPolicy {
    pub auth_mode: String,
    pub labels: String,
    pub approvals: String,
    /// Whether `shell-open` may render the engine's `ui://` views (`engine.mount.views`, D169; amendment 7.2).
    pub views: bool,
    /// Whether Loam may run commands of this engine as background MCP tasks (`engine.mount.tasks`, Mail F8).
    #[serde(default)]
    pub tasks: bool,
    /// Which facts about each call Loam tells the engine (`engine.mount.caller_identity`, #5639), in one order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub caller_identity: Vec<String>,
    /// Where a read-only command `commands` does not list is exposed (`engine.mount.expose`, each surface `true`
    /// unless it says `false`), of `agent` and `palette`. A mutation it does not list is exposed nowhere.
    pub expose: Vec<String>,
    /// Every command `engine.mount.commands` lists, in name order.
    pub commands: Vec<ProposalCommandPolicy>,
    /// Each command's preview, in command-name order.
    pub previews: Vec<ProposalPreviewSummary>,
    /// Each command exposed to agents, apps or the palette, in command-name order.
    pub exposed_commands: Vec<String>,
}

fn effect_text(effect: Effect) -> &'static str {
    match effect {
        Effect::Inspect => "inspect",
        Effect::PluginState => "plugin-state",
        Effect::External => "external",
        Effect::StoreWrite => "store-write",
        Effect::WorkspaceWrite => "workspace-write",
    }
}

/// The policy `engine` states (4.4: no `[engine.mount]` is `labels = "whole"`, `approvals = "none"`, no views).
pub fn mount_policy(engine: &Engine) -> ProposalMountPolicy {
    let mount = engine.mount.as_ref();
    let mut commands = Vec::new();
    if let Some(cmds) = mount.and_then(|m| m.commands.as_ref()) {
        for (name, ov) in cmds {
            let surfaces = ov.expose.as_ref();
            let expose = [
                ("agent", surfaces.and_then(|e| e.agent)),
                ("apps", surfaces.and_then(|e| e.apps)),
                ("palette", surfaces.and_then(|e| e.palette)),
            ]
            .into_iter()
            .filter(|(_, on)| *on == Some(true))
            .map(|(surface, _)| surface.to_owned())
            .collect();
            commands.push(ProposalCommandPolicy {
                name: name.clone(),
                expose,
                effects: ov
                    .effects
                    .iter()
                    .flatten()
                    .map(|e| effect_text(*e).to_owned())
                    .collect(),
                destructive: ov.destructive == Some(true),
                preview: ov.preview.as_ref().map(|p| ProposalPreviewSummary {
                    command: name.clone(),
                    preview_command: p.command.clone(),
                    input: p.input.clone(),
                    optional: p.optional.clone().unwrap_or_default(),
                }),
                task_state: ov.task_state.clone(),
            });
        }
    }
    let defaults = mount.and_then(|m| m.expose.as_ref());
    let expose = [
        ("agent", defaults.and_then(|e| e.agent)),
        ("palette", defaults.and_then(|e| e.palette)),
    ]
    .into_iter()
    .filter(|(_, on)| *on != Some(false))
    .map(|(surface, _)| surface.to_owned())
    .collect();
    ProposalMountPolicy {
        auth_mode: engine.auth.mode.as_str().to_owned(),
        labels: mount
            .and_then(|m| m.labels)
            .unwrap_or(Labels::Whole)
            .as_str()
            .to_owned(),
        approvals: mount
            .and_then(|m| m.approvals)
            .unwrap_or(Approvals::None)
            .as_str()
            .to_owned(),
        views: mount.and_then(|m| m.views) == Some(true),
        tasks: mount.and_then(|m| m.tasks) == Some(true),
        caller_identity: mount
            .map(|m| m.caller_identity())
            .unwrap_or_default()
            .iter()
            .map(|each| each.as_str().to_owned())
            .collect(),
        expose,
        previews: commands.iter().filter_map(|c| c.preview.clone()).collect(),
        exposed_commands: commands
            .iter()
            .filter(|c| !c.expose.is_empty())
            .map(|c| c.name.clone())
            .collect(),
        commands,
    }
}

/// One line of an upgrade's policy changes: what it is, in Loam's words, and its previous and new values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyChange {
    pub what: String,
    pub previous: String,
    pub new: String,
}

/// How `views` reads on consent (7.2: *"not allowed"* → *"allowed"*).
pub fn views_text(views: bool) -> &'static str {
    if views { "allowed" } else { "not allowed" }
}

/// What the engine learns about who is calling (#5639), as consent reads it.
pub fn caller_text(caller_identity: &[String]) -> &'static str {
    let has = |value: &str| caller_identity.iter().any(|each| each == value);
    match (has("account"), has("calling-app")) {
        (true, true) => "told a private ID for the signed-in account, and which app is asking",
        (true, false) => "told a private ID for the signed-in account, but not which app is asking",
        (false, true) => "told which app is asking, but not which account",
        (false, false) => "not told either one",
    }
}

/// How the exposure of commands `commands` does not list reads on consent.
pub fn defaults_text(expose: &[String]) -> String {
    if expose.is_empty() {
        "exposed nowhere".to_owned()
    } else {
        format!("read-only ones exposed to {}", expose.join(", "))
    }
}

/// How one listed command's policy reads on consent; `None` is a command the policy does not list.
pub fn command_text(command: Option<&ProposalCommandPolicy>) -> String {
    let Some(c) = command else {
        return "not listed".to_owned();
    };
    let mut parts = vec![if c.expose.is_empty() {
        "not exposed".to_owned()
    } else {
        format!("exposed to {}", c.expose.join(", "))
    }];
    if !c.effects.is_empty() {
        parts.push(format!("effects {}", c.effects.join(", ")));
    }
    if c.destructive {
        parts.push("destructive".to_owned());
    }
    if let Some(p) = &c.preview {
        parts.push(format!(
            "previewed by {} ({})",
            p.preview_command,
            preview_keys(p)
        ));
    }
    if let Some(ts) = &c.task_state {
        parts.push(format!("task state {ts}"));
    }
    parts.join("; ")
}

/// Each part of the policy an upgrade from `previous` to `new` changes, in the order consent lists them: auth,
/// labels, approvals, views, tasks, who is calling, the unlisted commands' exposure, then each listed command by name.
/// `host-setup`'s `policyChanges` (setup.js) holds the same rules and words; `tests/policy-changes.cases.json`
/// holds both to them.
pub fn policy_changes(
    previous: &ProposalMountPolicy,
    new: &ProposalMountPolicy,
) -> Vec<PolicyChange> {
    let mut changes = Vec::new();
    let mut push = |what: String, previous: String, new: String| {
        if previous != new {
            changes.push(PolicyChange {
                what,
                previous,
                new,
            });
        }
    };
    push(
        "Auth".into(),
        previous.auth_mode.clone(),
        new.auth_mode.clone(),
    );
    push("Labels".into(), previous.labels.clone(), new.labels.clone());
    push(
        "Approvals".into(),
        previous.approvals.clone(),
        new.approvals.clone(),
    );
    push(
        "Engine pages inside Loam".into(),
        views_text(previous.views).to_owned(),
        views_text(new.views).to_owned(),
    );
    push(
        "Background tasks".into(),
        views_text(previous.tasks).to_owned(),
        views_text(new.tasks).to_owned(),
    );
    push(
        "Account and app".into(),
        caller_text(&previous.caller_identity).to_owned(),
        caller_text(&new.caller_identity).to_owned(),
    );
    push(
        "Commands it does not list".into(),
        defaults_text(&previous.expose),
        defaults_text(&new.expose),
    );
    let mut names: Vec<&str> = previous
        .commands
        .iter()
        .chain(&new.commands)
        .map(|c| c.name.as_str())
        .collect();
    names.sort_unstable();
    names.dedup();
    for name in names {
        let find = |policy: &ProposalMountPolicy| {
            command_text(policy.commands.iter().find(|c| c.name == name))
        };
        push(format!("Command {name}"), find(previous), find(new));
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine(mount: &str) -> Engine {
        let text = format!(
            r#"{{"plugin_manifest_version":1,"plugin":{{"id":"mail","title":"Mail","version":"0.1.0","description":"Mail."}},"apps":[{{"id":"mail","path":"apps/mail"}}],"engine":{{"id":"loam-mail","kind":"http-service","mount_app":"mail","service_mode":"login","artifacts":{{"linux-x64":{{"path":"engines/linux-x64/loam-mail","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}}}},"auth":{{"mode":"agent"}}{mount}}}}}"#
        );
        crate::plugin_manifest::read(text.as_bytes())
            .expect("a valid manifest")
            .0
            .engine
            .expect("an engine")
    }

    fn lines(changes: &[PolicyChange]) -> Vec<String> {
        changes
            .iter()
            .map(|c| format!("{}: {} → {}", c.what, c.previous, c.new))
            .collect()
    }

    #[test]
    fn an_engine_with_no_mount_has_four_four_defaults() {
        let policy = mount_policy(&engine(""));
        assert_eq!(policy.auth_mode, "agent");
        assert_eq!(policy.labels, "whole");
        assert_eq!(policy.approvals, "none");
        assert!(!policy.views);
        assert_eq!(policy.expose, ["agent", "palette"]);
        assert!(policy.commands.is_empty() && policy.previews.is_empty());
    }

    #[test]
    fn the_manifest_reaches_every_part_of_the_policy() {
        let policy = mount_policy(&engine(
            r#","mount":{"expose":{"agent":false},"commands":{"mail-draft-show":{"expose":{"palette":true,"apps":true},"effects":["inspect"]},"mail-purge":{"destructive":true,"effects":["store-write"]}}}"#,
        ));
        assert_eq!(policy.expose, ["palette"]);
        assert_eq!(
            lines(&policy_changes(&mount_policy(&engine("")), &policy)),
            [
                "Commands it does not list: read-only ones exposed to agent, palette → read-only ones exposed to palette",
                "Command mail-draft-show: not listed → exposed to apps, palette; effects inspect",
                "Command mail-purge: not listed → not exposed; effects store-write; destructive",
            ]
        );
        assert_eq!(policy.exposed_commands, ["mail-draft-show"]);
    }

    #[test]
    fn an_upgrade_that_turns_views_on_or_off_lists_that_change_alone() {
        let off = mount_policy(&engine(r#","mount":{"labels":"whole"}"#));
        let on = mount_policy(&engine(r#","mount":{"labels":"whole","views":true}"#));
        assert_eq!(
            lines(&policy_changes(&off, &on)),
            ["Engine pages inside Loam: not allowed → allowed"]
        );
        assert_eq!(
            lines(&policy_changes(&on, &off)),
            ["Engine pages inside Loam: allowed → not allowed"]
        );
        assert!(policy_changes(&on, &on).is_empty());
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        previous: ProposalMountPolicy,
        new: ProposalMountPolicy,
        changes: Vec<String>,
    }

    #[test]
    fn the_shared_cases_hold_rust_to_the_words_host_setup_shows() {
        // `web/test/browser/host-setup.test.ts` renders the same cases through setup.js's `policyChanges`.
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../tests/policy-changes.cases.json"))
                .expect("the shared cases");
        assert!(cases.len() >= 6);
        for case in cases {
            assert_eq!(
                lines(&policy_changes(&case.previous, &case.new)),
                case.changes,
                "{}",
                case.name
            );
        }
    }
}
