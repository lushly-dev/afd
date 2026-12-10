//! The todo plugin through the test kit (phase 1 specification, sections 10.5 and 13): the
//! thirteen commands and the tasks suite's two are registered as the plugin's, the manifest equals
//! the backend's definitions, and each command answers one call.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::Path;
use std::sync::Arc;

use afd::{Actor, ActorKind, ApprovalPolicy, TaskSupport};
use serde_json::{Value, json};
use umbel::cli::{Console, Environment};
use umbel::plugins::{Asset, CompiledPlugin, PluginCommand, PluginError, Services};
use umbel::testkit::TestHost;
use umbel::testkit::mcp::Client;
use umbel::workspace::Overrides;
use umbel_plugin_todo::{MANIFEST, Todo, assets, plugin, task_commands};

#[derive(Clone)]
struct CompiledTodo(Todo);

impl CompiledPlugin for CompiledTodo {
    fn manifest(&self) -> &str {
        MANIFEST
    }

    fn assets(&self) -> &'static [Asset] {
        assets()
    }

    fn commands(&self, _services: Services) -> Result<Vec<PluginCommand>, PluginError> {
        Ok(self
            .0
            .commands()
            .into_iter()
            .map(|(definition, schema)| PluginCommand::definition(definition, schema))
            .collect())
    }
}

fn compiled() -> CompiledTodo {
    CompiledTodo(plugin())
}

const NAMES: [&str; 15] = [
    "todo-create",
    "todo-list",
    "todo-get",
    "todo-update",
    "todo-toggle",
    "todo-delete",
    "todo-clear",
    "todo-stats",
    "todo-create-batch",
    "todo-delete-batch",
    "todo-toggle-batch",
    "todo-restore",
    "todo-history",
    "todo-slow-task",
    "todo-confirm-task",
];

fn manifest() -> toml::Table {
    MANIFEST.parse().unwrap()
}

fn host() -> TestHost {
    TestHost::compiled(compiled()).boot().unwrap()
}

#[tokio::test]
async fn the_fifteen_commands_are_the_todo_plugins_with_clears_confirmation_prompt() {
    let host = host();
    let registry = host.host().registry();
    for name in NAMES {
        let command = registry
            .get(name)
            .unwrap_or_else(|| panic!("{name} missing"));
        let origin = &command.tool_meta.as_ref().unwrap()["dev.umbel/origin"];
        assert_eq!(origin["plugin"], "todo", "{name}");
        assert_eq!(origin["kind"], "compiled", "{name}");
    }
    let clear = registry.get("todo-clear").unwrap();
    assert_eq!(
        clear.confirm_prompt.as_deref(),
        Some("Delete these todos? This cannot be undone.")
    );
    assert_eq!(clear.destructive, Some(true));
    assert!(
        matches!(clear.approval, Some(ApprovalPolicy::Conditional(_))),
        "todo-clear must enforce non-human approval"
    );
    assert!(
        NAMES
            .iter()
            .filter(|name| **name != "todo-clear")
            .all(|name| matches!(
                registry.get(name).unwrap().approval,
                None | Some(ApprovalPolicy::NotRequired)
            ))
    );
    assert_eq!(
        registry.get("todo-create").unwrap().contexts.as_deref(),
        Some(&["todo-editing".to_owned()][..])
    );
    assert!(
        NAMES
            .iter()
            .filter(|name| !["todo-clear", "todo-confirm-task"].contains(name))
            .all(|name| registry.get(name).unwrap().confirm_prompt.is_none())
    );
    // The manifest's tasks (version 8 for the gated one): a test host's task store keeps input,
    // so the gated `todo-confirm-task` is a task too.
    let confirm = registry.get("todo-confirm-task").unwrap();
    assert_eq!(
        confirm.confirm_prompt.as_deref(),
        Some("Run the confirmed task?")
    );
    for name in NAMES {
        let expected =
            if ["todo-create-batch", "todo-slow-task", "todo-confirm-task"].contains(&name) {
                TaskSupport::Optional
            } else {
                TaskSupport::Never
            };
        assert_eq!(
            registry.get(name).unwrap().task_support(),
            expected,
            "{name}"
        );
    }

    let shown = host.call("plugin-show", json!({"plugin": "todo"})).await;
    let shown = shown.data.unwrap();
    assert_eq!(shown["instance"]["status"], "loaded");
    assert_eq!(shown["grants"]["items"], json!([]), "no grants");
    assert_eq!(shown["commands"].as_array().unwrap().len(), 15);
}

#[test]
fn the_manifests_schemas_and_effects_equal_the_backends_definitions() {
    let manifest = manifest();
    let commands = manifest["commands"].as_array().unwrap();
    let mut backend = todo_backend_rust::commands(Arc::new(todo_backend_rust::TodoStore::new()));
    // The backend's own definitions of the tasks suite's commands, before the plugin's override.
    let fixtures = todo_backend_rust::app::task_conformance_commands();
    let fixture_names: Vec<String> = fixtures
        .iter()
        .map(|(definition, _)| definition.name.clone())
        .collect();
    backend.extend(fixtures);
    assert_eq!(commands.len(), backend.len());
    // The plugin marks them mutations on purpose: Umbel runs a task only for a command whose
    // effects are more than inspect, so the manifest declares them plugin-state.
    let overridden: Vec<String> = task_commands()
        .into_iter()
        .filter(|(definition, _)| definition.is_mutation())
        .map(|(definition, _)| definition.name)
        .collect();
    assert_eq!(overridden, fixture_names);
    for (declared, (definition, schema)) in commands.iter().zip(&backend) {
        let name = definition.name.as_str();
        assert_eq!(declared["name"].as_str(), Some(name));
        assert_eq!(
            declared["description"].as_str(),
            Some(definition.description.as_str()),
            "{name}"
        );
        // The schema file is the backend's schema, exactly.
        let path = declared["input_schema"].as_str().unwrap();
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
        let on_disk: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(
            &on_disk, schema,
            "{name}: regenerate {path} from the backend"
        );
        let effects: Vec<&str> = declared["effects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|effect| effect.as_str().unwrap())
            .collect();
        let fixture = fixture_names.iter().any(|fixture| fixture == name);
        if fixture {
            // The backend's own definition writes nothing; only the plugin's override is a
            // mutation.
            assert!(!definition.is_mutation(), "{name}");
        }
        let expected = if fixture || definition.is_mutation() {
            ["plugin-state"]
        } else {
            ["inspect"]
        };
        assert_eq!(effects, expected, "{name}");
        assert_eq!(
            declared
                .get("confirm_prompt")
                .and_then(|prompt| prompt.as_str()),
            definition.confirm_prompt.as_deref(),
            "{name}"
        );
        assert_eq!(
            declared
                .get("destructive")
                .and_then(toml::Value::as_bool)
                .unwrap_or(false),
            definition.destructive.unwrap_or(false),
            "{name}"
        );
        let expected_approval = match &definition.approval {
            None | Some(ApprovalPolicy::NotRequired) => "none",
            Some(ApprovalPolicy::Required) => "required",
            Some(ApprovalPolicy::Conditional(_)) => "non-human",
            Some(other) => panic!("unexpected approval policy for {name}: {other:?}"),
        };
        assert_eq!(
            declared
                .get("approval")
                .and_then(toml::Value::as_str)
                .unwrap_or("none"),
            expected_approval,
            "{name}"
        );
        let contexts: Option<Vec<&str>> = declared.get("contexts").map(|contexts| {
            contexts
                .as_array()
                .unwrap()
                .iter()
                .map(|context| context.as_str().unwrap())
                .collect()
        });
        assert_eq!(
            contexts,
            definition
                .contexts
                .as_ref()
                .map(|contexts| contexts.iter().map(String::as_str).collect()),
            "{name}"
        );
        assert_eq!(
            declared
                .get("task")
                .and_then(toml::Value::as_str)
                .unwrap_or("never"),
            definition.task_support().as_str(),
            "{name}"
        );
    }
    // The manifest declares the backend's contexts.
    let declared: Vec<&str> = manifest["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|context| context["name"].as_str().unwrap())
        .collect();
    let backend: Vec<String> = todo_backend_rust::app::contexts()
        .into_iter()
        .map(|context| context.name)
        .collect();
    assert_eq!(declared, backend);
    assert_eq!(
        manifest["plugin"]["domains"],
        toml::Value::Array(vec![toml::Value::from("todo")])
    );
    assert!(
        !manifest.contains_key("grants"),
        "the plugin declares no grants"
    );
}

#[tokio::test]
async fn each_command_answers_one_call() {
    let host = host();
    let created = host
        .call("todo-create", json!({"title": "Write docs"}))
        .await;
    assert!(created.success, "{created:?}");
    let id = created.data.unwrap()["id"].as_str().unwrap().to_owned();

    let calls = [
        ("todo-get", json!({"id": id})),
        ("todo-list", json!({})),
        ("todo-update", json!({"id": id, "title": "Write more docs"})),
        ("todo-toggle", json!({"id": id})),
        ("todo-stats", json!({})),
        (
            "todo-create-batch",
            json!({"todos": [{"title": "One"}, {"title": "Two"}]}),
        ),
        ("todo-toggle-batch", json!({"ids": [id], "completed": true})),
        ("todo-delete", json!({"id": id})),
        ("todo-restore", json!({"ids": [id]})),
        ("todo-history", json!({"todoId": id})),
        ("todo-slow-task", json!({"delayMs": 0})),
        ("todo-confirm-task", json!({"note": "Signed off"})),
    ];
    for (name, input) in calls {
        let result = host.call(name, input).await;
        assert!(result.success, "{name}: {result:?}");
    }
    // `todo-clear` holds non-human callers (TestHost::call uses ActorKind::Test), so run it as a
    // person here; the regression tests below assert the hold for non-human and MCP callers.
    let human = host
        .host()
        .context(Actor::new(ActorKind::Human).with_id("ada"));
    let cleared = host
        .host()
        .registry()
        .execute(
            "todo-clear",
            json!({"all": true, "confirm": true}),
            Some(human),
        )
        .await;
    assert!(cleared.success, "todo-clear: {cleared:?}");
    // The backend's commands record their own changes, so the history works under Umbel too.
    let history = host
        .call("todo-history", json!({"todoId": id, "limit": 100}))
        .await
        .data
        .unwrap();
    let commands: Vec<&str> = history["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["command"].as_str().unwrap())
        .collect();
    assert_eq!(commands.first(), Some(&"todo-clear"), "{history}");
    assert!(commands.contains(&"todo-restore"), "{history}");
    assert_eq!(commands.last(), Some(&"todo-create"), "{history}");
    let created = host.call("todo-create", json!({"title": "Last"})).await;
    let last = created.data.unwrap()["id"].as_str().unwrap().to_owned();
    let deleted = host.call("todo-delete-batch", json!({"ids": [last]})).await;
    assert!(deleted.success, "{deleted:?}");

    let stats = host.call("todo-stats", json!({})).await.data.unwrap();
    assert_eq!(stats["total"], 0, "{stats}");
}

#[tokio::test]
async fn a_bad_input_is_refused_with_the_backends_validation_error() {
    let host = host();
    let result = host.call("todo-create", json!({"title": ""})).await;
    assert!(!result.success);
    assert_eq!(result.error.unwrap().code, "VALIDATION_ERROR");
}

#[test]
fn the_mounted_fixture_declares_the_same_effects_prompt_and_destructive_as_the_compiled_manifest() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/plugins/todo-http/umbel-plugin.toml");
    let text = std::fs::read_to_string(&path).unwrap();
    umbel::plugins::Manifest::parse(&text, "todo-http").expect("the fixture is a valid manifest");
    let mounted: toml::Table = text.parse().unwrap();
    let compiled = manifest();
    // (name, effect, confirmation prompt, destructive, approval) of every command, sorted.
    let declared = |entries: &toml::Value, key: &str| {
        let mut found: Vec<(String, String, Option<String>, bool, String)> = entries
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry[key].as_str().unwrap().to_owned(),
                    entry["effects"][0].as_str().unwrap().to_owned(),
                    entry
                        .get("confirm_prompt")
                        .and_then(toml::Value::as_str)
                        .map(str::to_owned),
                    entry
                        .get("destructive")
                        .and_then(toml::Value::as_bool)
                        .unwrap_or(false),
                    entry
                        .get("approval")
                        .and_then(toml::Value::as_str)
                        .unwrap_or("none")
                        .to_owned(),
                )
            })
            .collect();
        found.sort();
        found
    };
    // A mounted tool cannot be a task, so the fixture leaves out the tasks suite's commands.
    let tasks: Vec<String> = task_commands()
        .into_iter()
        .map(|(definition, _)| definition.name)
        .collect();
    let mut shared = declared(&compiled["commands"], "name");
    shared.retain(|(name, ..)| !tasks.contains(name));
    assert_eq!(declared(&mounted["mount"]["tools"], "tool"), shared);
}

#[tokio::test]
async fn mcp_agents_cannot_bypass_todo_clear_even_with_confirm_true() {
    let host = host();
    let created = host.call("todo-create", json!({"title": "Keep me"})).await;
    assert!(created.success, "{created:?}");

    for mut client in Client::lanes(host.host()).await {
        let label = client.label();
        // Without `confirm: true`, default confirmation stops the call first.
        let unconfirmed = client.afd_call("todo-clear", json!({"all": true})).await;
        assert_eq!(unconfirmed["success"], false, "{label}: {unconfirmed}");
        assert_eq!(
            unconfirmed["error"]["code"], "CONFIRMATION_REQUIRED",
            "{label}: {unconfirmed}"
        );

        // Passing `confirm: true` cannot bypass `todo-clear`'s non-human approval gate.
        let held = client
            .call(
                "afd-call",
                json!({ "command": "todo-clear", "input": {"all": true}, "confirm": true }),
            )
            .await;
        assert_eq!(held["success"], false, "{label}: {held}");
        assert_eq!(
            held["error"]["code"], "APPROVAL_REQUIRED",
            "{label}: {held}"
        );
        assert!(
            !held.to_string().contains("approvalToken"),
            "{label}: {held}"
        );
        let batch = client
            .call(
                "afd-batch",
                json!({
                    "commands": [{
                        "command": "todo-clear",
                        "input": { "all": true }
                    }],
                    "confirm": ["todo-clear"],
                }),
            )
            .await;
        assert_eq!(
            batch["results"][0]["result"]["error"]["code"], "APPROVAL_REQUIRED",
            "{label}: {batch}"
        );
        assert!(
            !batch.to_string().contains("approvalToken"),
            "{label}: {batch}"
        );
        let piped = client
            .call(
                "afd-pipe",
                json!({
                    "steps": [{
                        "command": "todo-clear",
                        "input": { "all": true }
                    }],
                    "confirm": ["todo-clear"],
                }),
            )
            .await;
        assert_eq!(piped["steps"][0]["status"], "failure", "{label}: {piped}");
        assert_eq!(piped["metadata"]["completedSteps"], 0, "{label}: {piped}");
        assert_eq!(
            piped["steps"][0]["error"]["code"], "APPROVAL_REQUIRED",
            "{label}: {piped}"
        );
        assert!(
            !piped.to_string().contains("approvalToken"),
            "{label}: {piped}"
        );
    }

    let stats = host.call("todo-stats", json!({})).await.data.unwrap();
    assert_eq!(stats["total"], 1, "todos must remain intact: {stats}");
}

#[tokio::test]
async fn non_human_callers_are_held_on_todo_clear_while_human_callers_succeed() {
    let host = host();
    let created = host
        .call("todo-create", json!({"title": "Protected"}))
        .await;
    assert!(created.success, "{created:?}");

    let non_human_actors = [
        Actor::new(ActorKind::Agent).with_id("agent-1"),
        Actor::new(ActorKind::Service).with_id("svc-1"),
        Actor::new(ActorKind::Script).with_id("script-1"),
        Actor::new(ActorKind::Test).with_id("test-1"),
        Actor::new(ActorKind::Agent)
            .with_id("agent-1")
            .with_on_behalf_of("human:ada"),
    ];
    for actor in non_human_actors {
        let context = host.host().context(actor.clone());
        let held = host
            .host()
            .registry()
            .execute(
                "todo-clear",
                json!({"all": true, "confirm": true}),
                Some(context),
            )
            .await;
        assert!(!held.success, "{actor:?}: {held:?}");
        assert_eq!(
            held.error.as_ref().unwrap().code,
            "APPROVAL_REQUIRED",
            "{actor:?}: {held:?}"
        );
    }
    let stats = host.call("todo-stats", json!({})).await.data.unwrap();
    assert_eq!(stats["total"], 1, "{stats}");

    // A direct human caller clears the todos without an approval hold.
    let human = host
        .host()
        .context(Actor::new(ActorKind::Human).with_id("ada"));
    let cleared = host
        .host()
        .registry()
        .execute(
            "todo-clear",
            json!({"all": true, "confirm": true}),
            Some(human),
        )
        .await;
    assert!(cleared.success, "{cleared:?}");
    let stats = host.call("todo-stats", json!({})).await.data.unwrap();
    assert_eq!(stats["total"], 0, "{stats}");
}

struct YesConsole;

impl Console for YesConsole {
    fn is_interactive(&self) -> bool {
        true
    }

    fn ask(&self, _text: &str) -> bool {
        true
    }
}

#[tokio::test]
async fn human_cli_caller_runs_todo_clear_without_approval_hold() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("umbel.toml"),
        "config_version = 10\n\n[plugins]\nenabled = [\"todo\"]\n\n[plugins.todo]\nsource = \"compiled:todo\"\n",
    )
    .unwrap();
    let env = Environment {
        cwd: dir.path().to_path_buf(),
        workspace: None,
        overrides: Overrides::default(),
        console: Arc::new(YesConsole),
        vars: Default::default(),
        clock: None,
    };
    let mut stdout = Vec::new();
    let code = umbel::cli::run(
        ["umbel-todo", "todo", "clear", "all=true"],
        &env,
        &mut stdout,
        |builder| builder.with_compiled(compiled()),
    )
    .await;
    let out = String::from_utf8(stdout).unwrap();
    assert_eq!(code, 0, "{out}");
    let reply: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(reply["success"], true, "{reply}");
}
