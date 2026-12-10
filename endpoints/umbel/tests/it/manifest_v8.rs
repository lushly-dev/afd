//! The plugin manifest, version 8 (D241; the phase 5 specification's amendments from D231, item
//! 4): a command gated by `confirm_prompt` or an approval may be `task = "optional"`, and its task
//! asks its person. Versions 5 to 7 refuse the pair, naming version 8; version 8 still refuses
//! `required` beside a gate, `confirm = "require-human"`, `authority_prompt`, a mounted tool and a
//! component command; a gated step is never a task in a pipeline; a host whose task store keeps
//! no input registers the command inline; and the schema file accepts and refuses the same
//! manifests. The task that asks, end to end, is in `tasks/input.rs`.
use std::path::Path;

use crate::support;
use jsonschema::Validator;
use serde_json::Value;
use support::plugins::{Raw, closure, config, seal};
use umbel::plugins::{Manifest, PluginError, TaskMode};

const FILE: &str = "umbel-plugin.toml";
const CONFIRM: &str = "confirm_prompt = \"Cancel it?\"";
const APPROVE: &str = "approval = \"required\"";
const NON_HUMAN: &str = "approval = \"non-human\"";

fn head(version: u32, kind: &str) -> String {
    let extra = match kind {
        "component" => "\n[component]\npath = \"orders.wasm\"\n",
        _ => "",
    };
    format!(
        "manifest_version = {version}\nprotocol = 1\n\n[plugin]\nid = \"orders\"\ntitle = \"Orders\"\nversion = \"0.1.0\"\ndescription = \"Orders a person confirms.\"\nkind = \"{kind}\"\ndomains = [\"orders\"]\n{extra}"
    )
}

/// A command `orders-<name>` writing plugin state, with `keys` appended.
fn command(name: &str, keys: &str) -> String {
    format!(
        "\n[[commands]]\nname = \"orders-{name}\"\ndescription = \"Do {name}.\"\neffects = [\"plugin-state\"]\ninput_schema = {{ type = \"object\", properties = {{ space = {{ type = \"string\" }} }} }}\n{keys}\n"
    )
}

fn on(version: u32, body: &str) -> String {
    format!("{}{body}", head(version, "compiled"))
}

fn parse(text: &str) -> Result<Manifest, PluginError> {
    Manifest::parse_retired(text, FILE)
}

/// The refusal of `text`: `PLUGIN_MANIFEST_INVALID` naming `key` and holding `problem`.
#[track_caller]
fn invalid(text: &str, key: &str, problem: &str) -> PluginError {
    let error = parse(text).expect_err(text);
    assert_eq!(error.code(), "PLUGIN_MANIFEST_INVALID", "{text}: {error}");
    assert!(error.message().contains(key), "{text}: {error}");
    assert!(error.message().contains(problem), "{text}: {error}");
    error
}

#[test]
fn version_8_admits_an_optional_task_beside_a_confirmation_or_an_approval() {
    let manifest = parse(&on(
        8,
        &format!(
            "{}{}{}",
            command("cancel", &format!("{CONFIRM}\ntask = \"optional\"")),
            command("refund", &format!("{APPROVE}\ntask = \"optional\"")),
            command("void", &format!("{NON_HUMAN}\ntask = \"optional\"")),
        ),
    ))
    .unwrap();
    assert_eq!(manifest.manifest_version, 8);
    for command in &manifest.commands {
        assert_eq!(command.task, TaskMode::Optional, "{}", command.name);
        // Served as a task where tasks keep their input, inline where they keep none.
        assert_eq!(command.served_task(true), TaskMode::Optional);
        assert_eq!(command.served_task(false), TaskMode::Never);
        // Never a task as a pipeline's step.
        assert_eq!(command.step_task(), TaskMode::Never);
    }
    // An ungated task is served and stepped as it says, wherever it runs.
    let plain = parse(&on(8, &command("archive", "task = \"required\""))).unwrap();
    let archive = &plain.commands[0];
    assert_eq!(archive.served_task(false), TaskMode::Required);
    assert_eq!(archive.step_task(), TaskMode::Required);
}

#[test]
fn versions_5_to_7_refuse_a_gated_task_naming_version_8() {
    for version in [5, 6, 7] {
        for (gate, key) in [
            (CONFIRM, "confirm_prompt"),
            (APPROVE, "approval"),
            (NON_HUMAN, "approval"),
        ] {
            let text = on(
                version,
                &command("cancel", &format!("{gate}\ntask = \"optional\"")),
            );
            let error = invalid(&text, "commands[0].task", key);
            assert!(
                error.message().contains("manifest_version = 8"),
                "{version}: {error}"
            );
        }
    }
}

#[test]
fn version_8_still_refuses_what_would_wait_elsewhere_or_could_not_run_inline() {
    // `required` beside a gate: a host whose tasks keep no input could not serve it.
    for gate in [CONFIRM, APPROVE, NON_HUMAN] {
        invalid(
            &on(
                8,
                &command("cancel", &format!("{gate}\ntask = \"required\"")),
            ),
            "commands[0].task",
            "may only be \"optional\"",
        );
    }
    // `confirm = "require-human"`: the person page's relay is not a task's question.
    let human = command(
        "approve",
        &format!(
            "{CONFIRM}\nconfirm = \"require-human\"\nexpose = {{ mcp = false, agent = false, cli = true }}\ntask = \"optional\""
        ),
    );
    invalid(
        &on(8, &human),
        "commands[0].task",
        "confirm = \"require-human\"",
    );
    // `authority_prompt`, in a memory plugin: a person at a terminal.
    let memory = format!(
        "{}\n[[grants]]\nname = \"memory_write\"\nreason = \"Records what the person says.\"\n",
        head(8, "compiled")
    );
    invalid(
        &format!(
            "{memory}{}",
            command(
                "remember",
                "authority_prompt = \"Record it as yours?\"\njournal = { mode = \"plain\" }\ntask = \"optional\""
            )
        )
        .replace("\"plugin-state\"", "\"store-write\""),
        "commands[0].task",
        "authority_prompt",
    );
    // A component command.
    invalid(
        &format!(
            "{}{}",
            head(8, "component"),
            command("cancel", &format!("{CONFIRM}\ntask = \"optional\""))
        ),
        "commands[0].task",
        "component",
    );
    // A mounted tool takes no `task`, gated or not.
    let mounted = "manifest_version = 8\nprotocol = 1\n[plugin]\nid = \"tickets\"\ntitle = \"Tickets\"\nversion = \"0.1.0\"\ndescription = \"A mounted server.\"\nkind = \"mounted\"\ndomains = [\"tickets\"]\n[mount]\nprefix = \"tickets\"\ntransport = \"stdio\"\ncommand = [\"tickets-mcp\"]\n[[mount.tools]]\ntool = \"close\"\nconfirm_prompt = \"Close it?\"\ntask = \"optional\"\n";
    invalid(mounted, "mount.tools[0]", "mounted tool");
    // The refusals every task has stay: digest journaling, no MCP exposure.
    for (keys, problem) in [
        ("journal = { mode = \"digest\" }", "digest"),
        ("expose = { mcp = false }", "expose.mcp"),
    ] {
        invalid(
            &on(
                8,
                &command("cancel", &format!("{CONFIRM}\ntask = \"optional\"\n{keys}")),
            ),
            "commands[0].task",
            problem,
        );
    }
}

/// A sealed host with the version 8 `body`, each of `commands` answering its input.
fn sealed(body: &str, commands: &'static [&'static str]) -> Result<umbel::Host, umbel::HostError> {
    let plugin = Raw::upgraded(on(8, body), move |_| {
        Ok(commands
            .iter()
            .map(|name| closure(name, |input, _| afd::success(input)))
            .collect())
    });
    let config = config(&[("orders", "")], "").replace("config_version = 2", "config_version = 5");
    let dir = support::workspace(&config);
    seal(dir.path(), |b| b.with_compiled(plugin))
}

#[test]
fn a_single_deployment_registers_a_gated_task_as_its_manifest_says() {
    let host = sealed(
        &command("cancel", &format!("{CONFIRM}\ntask = \"optional\"")),
        &["orders-cancel"],
    )
    .unwrap();
    let cancel = host.registry().get("orders-cancel").unwrap();
    assert_eq!(cancel.task_support(), afd::TaskSupport::Optional);
    assert_eq!(cancel.confirm_prompt.as_deref(), Some("Cancel it?"));
}

#[test]
fn at_seal_a_pipeline_is_never_a_task_through_a_gated_step() {
    let pipeline = |step: &str| {
        format!(
            "{}{}\n[[pipelines]]\nname = \"orders-all\"\ndescription = \"Run it.\"\neffects = [\"plugin-state\"]\ninput_schema = {{ type = \"object\" }}\ntask = \"optional\"\nexpose = {{ mcp = true, agent = false, cli = false }}\n[[pipelines.steps]]\ncommand = \"orders-{step}\"\ninput = {{ space = \"$input.space\" }}\n",
            command("cancel", &format!("{CONFIRM}\ntask = \"optional\"")),
            command("refund", &format!("{APPROVE}\ntask = \"optional\"")),
        ) + &command("archive", "task = \"optional\"")
    };
    let commands: &'static [&'static str] = &["orders-cancel", "orders-refund", "orders-archive"];
    for step in ["cancel", "refund"] {
        let error = sealed(&pipeline(step), commands).err().unwrap();
        assert_eq!(error.code(), "PLUGIN_MANIFEST_INVALID", "{error}");
        assert!(error.message().contains("pipelines[0].task"), "{error}");
        assert!(
            error.message().contains(&format!("orders-{step}")),
            "{error}"
        );
        assert!(error.message().contains("is a gated task"), "{error}");
    }
    // An ungated step that is never a task is named as such, without a gate.
    let never = format!(
        "{}\n[[pipelines]]\nname = \"orders-all\"\ndescription = \"Run it.\"\neffects = [\"plugin-state\"]\ninput_schema = {{ type = \"object\" }}\ntask = \"optional\"\nexpose = {{ mcp = true, agent = false, cli = false }}\n[[pipelines.steps]]\ncommand = \"orders-tidy\"\ninput = {{ space = \"$input.space\" }}\n",
        command("tidy", "")
    );
    let error = sealed(&never, &["orders-tidy"]).err().unwrap();
    assert!(error.message().contains("is never a task"), "{error}");
    assert!(!error.message().contains("gated"), "{error}");
    // The same pipeline over the ungated step is a task.
    let host = sealed(&pipeline("archive"), commands).unwrap();
    assert_eq!(
        host.registry().get("orders-all").unwrap().task_support(),
        afd::TaskSupport::Optional
    );
}

/// A sealed host whose compiled `orders` plugin hands its own finished definition of
/// `orders-cancel`, with `mode` as its confirmation mode, against a manifest whose command has
/// `keys`.
fn with_definition(
    keys: &str,
    prompt: Option<&'static str>,
    mode: Option<afd::CommandConfirmationMode>,
) -> Result<umbel::Host, umbel::HostError> {
    let plugin = Raw::upgraded(on(8, &command("cancel", keys)), move |_| {
        let mut definition = afd::CommandDefinition::new(
            "orders-cancel",
            "Do cancel.",
            vec![],
            support::plugins::Closure(Box::new(|input, _| afd::success(input))),
        )
        .with_mutation(true);
        if let Some(prompt) = prompt {
            definition = definition.with_confirm_prompt(prompt);
        }
        definition.confirmation_mode = mode;
        let schema = serde_json::json!({
            "type": "object",
            "properties": { "space": { "type": "string" } },
        });
        Ok(vec![umbel::plugins::PluginCommand::definition(
            definition, schema,
        )])
    });
    let config = config(&[("orders", "")], "").replace("config_version = 2", "config_version = 5");
    let dir = support::workspace(&config);
    seal(dir.path(), |b| b.with_compiled(plugin))
}

#[test]
fn a_compiled_definition_may_not_make_itself_host_verified() {
    let host_verified = Some(afd::CommandConfirmationMode::HostVerified);
    // An ordinary confirmation as a task, no gate at all as a task, and a confirmation alone:
    // each refused at load when the definition brings its own mode.
    for (keys, prompt) in [
        (
            format!("{CONFIRM}\ntask = \"optional\""),
            Some("Cancel it?"),
        ),
        ("task = \"optional\"".to_owned(), None),
        (CONFIRM.to_owned(), Some("Cancel it?")),
    ] {
        let error = with_definition(&keys, prompt, host_verified).err().unwrap();
        assert_eq!(error.code(), "PLUGIN_MANIFEST_INVALID", "{keys}: {error}");
        assert!(error.message().contains("orders-cancel"), "{error}");
        assert!(error.message().contains("confirmation mode"), "{error}");
        // The same definition without its own mode loads: only the mode differed.
        let host = with_definition(&keys, prompt, None).unwrap();
        let cancel = host.registry().get("orders-cancel").unwrap();
        assert!(cancel.confirmation_mode.is_none(), "{keys}");
    }
}

// ── The schema ─────────────────────────────────────────────────────────────────────────────────

fn schemas_dir() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas")
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap())
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn validator(version: u32) -> Validator {
    let schema = read(&schemas_dir().join(format!("plugin-manifest.v{version}.json")));
    jsonschema::meta::validate(&schema).unwrap();
    jsonschema::validator_for(&schema).unwrap()
}

fn as_json(text: &str) -> Value {
    serde_json::to_value(text.parse::<toml::Table>().unwrap()).unwrap()
}

fn as_toml(instance: &Value) -> String {
    toml::to_string(&toml::Value::try_from(instance).unwrap()).unwrap()
}

#[test]
fn the_schema_accepts_and_refuses_the_same_manifests() {
    let schema = validator(8);
    let gated =
        |gate: &str, task: &str| on(8, &command("cancel", &format!("{gate}\ntask = \"{task}\"")));
    let accepted = [
        gated(CONFIRM, "optional"),
        gated(APPROVE, "optional"),
        gated(NON_HUMAN, "optional"),
        gated(CONFIRM, "never"),
        on(8, &command("archive", "task = \"required\"")),
    ];
    for text in &accepted {
        if let Err(error) = schema.validate(&as_json(text)) {
            panic!("the schema refused {text}: {error}");
        }
        if let Err(error) = parse(text) {
            panic!("the host refused {text}: {error}");
        }
    }
    let refused = [
        gated(CONFIRM, "required"),
        gated(APPROVE, "required"),
        gated(NON_HUMAN, "required"),
        on(
            8,
            &command(
                "cancel",
                &format!("{CONFIRM}\ntask = \"optional\"\njournal = {{ mode = \"digest\" }}"),
            ),
        ),
        // A person's own gates: the terminal, the person page, `authority_prompt`.
        on(
            8,
            &command(
                "approve",
                &format!(
                    "{CONFIRM}\nconfirm = \"require-human\"\nexpose = {{ mcp = false, agent = false, cli = true }}\ntask = \"optional\""
                ),
            ),
        ),
        on(
            8,
            &command(
                "approve",
                &format!(
                    "{CONFIRM}\nconfirm = \"require-human\"\nperson = {{ cli = \"terminal\" }}\nexpose = {{ mcp = false, agent = false, cli = true }}\ntask = \"optional\""
                ),
            ),
        ),
        format!(
            "{}\n[[grants]]\nname = \"memory_write\"\nreason = \"Records what the person says.\"\n{}",
            head(8, "compiled"),
            command(
                "remember",
                "authority_prompt = \"Record it as yours?\"\njournal = { mode = \"plain\" }\ntask = \"optional\""
            )
            .replace("\"plugin-state\"", "\"store-write\"")
        ),
    ];
    for text in &refused {
        assert!(
            !schema.is_valid(&as_json(text)),
            "the schema accepted {text}"
        );
        assert!(parse(text).is_err(), "the host accepted {text}");
    }
    // Both `require-human` forms are also refused without MCP exposure, so pin the host's own
    // reason: `gate_refusal` runs first and names the person's gate.
    for text in &refused[4..6] {
        let error = parse(text).unwrap_err().to_string();
        assert!(error.contains("require-human"), "{error}");
    }
    // Version 7's schema refuses the gated task version 8 admits.
    let v7 = validator(7);
    let mut lowered = as_json(&gated(CONFIRM, "optional"));
    lowered["manifest_version"] = serde_json::json!(7);
    assert!(!v7.is_valid(&lowered));
}

#[test]
fn the_version_8_examples_validate_and_load() {
    let schema = validator(8);
    let example = |name: &str| read(&schemas_dir().join("examples").join(name));
    let declared = example("plugin-manifest.v8.json");
    schema.validate(&declared).unwrap();
    let manifest = parse(&as_toml(&declared)).unwrap();
    assert_eq!(manifest.manifest_version, 8);
    let tasks: Vec<_> = manifest.commands.iter().map(|c| c.task).collect();
    assert_eq!(
        tasks,
        [TaskMode::Optional, TaskMode::Optional, TaskMode::Required]
    );
    let defaults = example("plugin-manifest.v8.defaults.json");
    schema.validate(&defaults).unwrap();
    assert_eq!(
        parse(&as_toml(&defaults)).unwrap().commands[0].task,
        TaskMode::Never
    );
    // A version 7 manifest lifted to version 8 is a version 8 manifest: nothing was taken away.
    let mut lifted = example("plugin-manifest.v7.json");
    lifted["manifest_version"] = serde_json::json!(8);
    schema.validate(&lifted).unwrap();
    parse(&as_toml(&lifted)).unwrap();
}
