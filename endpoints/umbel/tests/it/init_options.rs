//! `init`'s general options (#4023): `--grant-access`, `--person`, `--person-page`,
//! `--decision-ttl-s` and `--first-class-tools`, run in process with two compiled fixture
//! plugins, since the stock binary compiles in none. Each option is written into the table it
//! names, whatever the order of `--plugins`; each is refused, with a suggestion and nothing
//! written, when it breaks the parser's rule or names what `--plugins` does not enable.
//! Every name and path is invented.

use std::path::Path;

use serde_json::Value;
use umbel::HostBuilder;
use umbel::plugins::sdk;

use crate::support::records::{Notes, manifest};

/// The fixture `notes` plugin under another id, with a `content_write` grant as well, which
/// takes no default access.
fn jots() -> String {
    manifest().replace("notes", "jots").replace(
        "[[grants]]\nname = \"records_write\"",
        "[[grants]]\nname = \"content_write\"\nreason = \"Writes files.\"\n\n[[grants]]\nname = \"records_write\"",
    )
}

fn configure(builder: HostBuilder) -> HostBuilder {
    builder
        .with_compiled(sdk(Notes::new()))
        .with_compiled(sdk(Notes::with_manifest(jots())))
}

/// `umbel <args>` in `cwd`, in process, with both fixtures compiled in: the exit code and the
/// one JSON result.
async fn umbel(cwd: &Path, args: &[&str]) -> (i32, Value) {
    umbel_with(cwd, args, configure).await
}

/// [`umbel`] with the plugins `configure` compiles in.
async fn umbel_with(
    cwd: &Path,
    args: &[&str],
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> (i32, Value) {
    let mut environment = umbel::cli::Environment::from_process();
    environment.cwd = cwd.to_path_buf();
    environment.workspace = None;
    let mut out = Vec::new();
    let code = umbel::cli::run(
        std::iter::once("umbel").chain(args.iter().copied()),
        &environment,
        &mut out,
        configure,
    )
    .await;
    let value = serde_json::from_slice(&out)
        .unwrap_or_else(|_| panic!("{args:?}: {}", String::from_utf8_lossy(&out)));
    (code, value)
}

#[tokio::test]
async fn each_option_is_written_into_its_table_whatever_the_order_of_plugins() {
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    // `notes`' grant comes first, so a line appended after `init` would land in `jots`'.
    let args = [
        "init",
        "umbel-ws",
        "--plugins",
        "notes,jots",
        "--grant-access",
        "notes.records_write=space",
        "--person",
        "human:local",
        "--person-page",
        "127.0.0.1:7421",
        "--decision-ttl-s",
        "3600",
        "--first-class-tools",
        "notes-write,workspace-show",
    ];
    let mut dry_args = args.to_vec();
    dry_args.push("--dry-run");
    let (code, dry) = umbel(home.path(), &dry_args).await;
    assert_eq!(code, 0, "{dry}");
    assert!(!ws.exists(), "--dry-run wrote {}", ws.display());
    let data = &dry["data"];
    assert_eq!(data["dryRun"], true, "{data}");
    assert_eq!(data["plugins"][0]["grants"][0]["name"], "records_write");
    assert_eq!(data["plugins"][0]["grants"][0]["defaultAccess"], "space");
    assert!(
        data["plugins"][1]["grants"][1]
            .get("defaultAccess")
            .is_none()
    );
    assert_eq!(data["person"], "human:local", "{data}");
    assert_eq!(data["personPage"], "127.0.0.1:7421", "{data}");
    assert_eq!(data["decisionTtlS"], 3600, "{data}");
    assert_eq!(
        data["firstClassTools"],
        serde_json::json!(["notes-write", "workspace-show"])
    );
    let text = data["toml"].as_str().unwrap().to_owned();
    let config: toml::Table = text.parse().unwrap();
    let grants = |id: &str| config["plugins"][id]["grants"].as_table().unwrap().clone();
    assert_eq!(
        grants("notes")["records_write"]["default_access"].as_str(),
        Some("space"),
        "{text}"
    );
    for (grant, entry) in grants("jots") {
        assert!(
            entry.get("default_access").is_none(),
            "jots.{grant}: {text}"
        );
    }
    assert_eq!(
        config["spaces"]["main"]["person"].as_str(),
        Some("human:local")
    );
    assert_eq!(config["person"]["decision_ttl_s"].as_integer(), Some(3600));
    assert_eq!(config["person"]["local"]["enabled"].as_bool(), Some(true));
    assert_eq!(
        config["person"]["local"]["bind"].as_str(),
        Some("127.0.0.1:7421")
    );
    assert_eq!(
        config["mcp"]["first_class_tools"],
        toml::Value::Array(vec!["notes-write".into(), "workspace-show".into()])
    );
    assert_eq!(config["config_version"].as_integer(), Some(10), "{text}");
    assert!(config.get("auth").is_none(), "no hosted mode: {text}");

    let (code, written) = umbel(home.path(), &args).await;
    assert_eq!(code, 0, "{written}");
    assert_eq!(written["data"]["person"], "human:local", "{written}");
    assert_eq!(
        std::fs::read_to_string(ws.join("umbel.toml")).unwrap(),
        text
    );
    let workspace = ws.display().to_string();
    let (code, doctor) = umbel(
        home.path(),
        &["--workspace", &workspace, "workspace", "doctor"],
    )
    .await;
    assert_eq!(code, 0, "{doctor}");
    assert_eq!(doctor["data"]["healthy"], true, "{doctor}");

    // Never a change to an existing umbel.toml, with any option.
    let (code, again) = umbel(
        home.path(),
        &["init", "umbel-ws", "--person", "human:other"],
    )
    .await;
    assert_eq!(code, 1, "{again}");
    assert_eq!(again["error"]["code"], "ALREADY_EXISTS", "{again}");
    assert!(
        again["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("workspace doctor")
    );
    assert!(
        again["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("a person")
    );
    assert_eq!(
        std::fs::read_to_string(ws.join("umbel.toml")).unwrap(),
        text
    );
}

#[tokio::test]
async fn the_options_that_need_no_plugin_are_written_without_one() {
    let home = tempfile::tempdir().unwrap();
    let (code, dry) = umbel(
        home.path(),
        &[
            "init",
            "umbel-ws",
            "--person",
            "human:local",
            "--decision-ttl-s",
            "60",
            "--first-class-tools",
            "workspace-show,afd-help",
            "--dry-run",
        ],
    )
    .await;
    assert_eq!(code, 0, "{dry}");
    let config: toml::Table = dry["data"]["toml"].as_str().unwrap().parse().unwrap();
    assert!(config.get("plugins").is_none(), "{config}");
    assert_eq!(config["person"]["decision_ttl_s"].as_integer(), Some(60));
    assert!(config["person"].get("local").is_none(), "{config}");
    assert_eq!(
        config["spaces"]["main"]["person"].as_str(),
        Some("human:local")
    );
    assert!(!home.path().join("umbel-ws").exists());
}

/// One refusal: its arguments after `init umbel-ws`, and words its message and its suggestion
/// hold.
struct Refused {
    args: &'static [&'static str],
    message: &'static str,
    suggestion: &'static str,
}

const REFUSED: &[Refused] = &[
    Refused {
        args: &["--grant-access", "notes.records_write=space"],
        message: "--grant-access needs --plugins",
        suggestion: "--plugins notes --grant-access notes.records_write=space",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "notes-records_write=space",
        ],
        message: "is not <plugin>.<grant>=<access>",
        suggestion: "private or space",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "jots.records_write=space",
        ],
        message: "jots, which --plugins does not enable",
        suggestion: "Add jots to --plugins, or name a plugin it enables: notes.",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "notes.memory_write=space",
        ],
        message: "notes declares no write grant memory_write",
        suggestion: "The write grants of notes that take a default access: records_write.",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "notes.records=space",
        ],
        message: "records is not a write grant",
        suggestion: "records_write",
    },
    Refused {
        args: &[
            "--plugins",
            "jots",
            "--grant-access",
            "jots.content_write=space",
        ],
        message: "the write grant content_write of jots takes no default access",
        suggestion: "The write grants of jots that take a default access: records_write.",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "notes.records_write=public",
        ],
        message: "public is not an access records_write takes",
        suggestion: "Give notes.records_write private or space.",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "notes.records_write=space",
            "--grant-access",
            "notes.records_write=private",
        ],
        message: "sets notes.records_write twice",
        suggestion: "one access",
    },
    Refused {
        args: &["--person", "local"],
        message: "--person local is not a principal string human:<id>",
        suggestion: "human:local",
    },
    Refused {
        args: &["--person", "agent:local"],
        message: "--person agent:local is not a principal string human:<id>",
        suggestion: "human:<id>",
    },
    Refused {
        args: &["--person-page", "0.0.0.0:7421"],
        message: "must be a loopback address",
        suggestion: "127.0.0.1:7421",
    },
    Refused {
        args: &["--person-page", "127.0.0.1"],
        message: "must be an address and a port",
        suggestion: "127.0.0.1:7421",
    },
    Refused {
        args: &["--decision-ttl-s", "59"],
        message: "--decision-ttl-s 59 is outside 60 to 86400 seconds",
        suggestion: "the default of 600",
    },
    Refused {
        args: &["--decision-ttl-s", "86401"],
        message: "--decision-ttl-s 86401 is outside 60 to 86400 seconds",
        suggestion: "from 60 to 86400",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--first-class-tools",
            "notes-write,notes-plain,notes-spread,notes-both,notes-read,workspace-show,event-list,space-list,plugin-list",
        ],
        message: "names 9 tools; at most 8 are first-class",
        suggestion: "Name at most 8",
    },
    Refused {
        args: &["--first-class-tools", "notes-write"],
        message: "names notes-write, which neither the host nor a plugin --plugins names exposes to MCP",
        suggestion: "a plugin's command needs that plugin in --plugins: workspace-show",
    },
    Refused {
        args: &["--plugins", "notes", "--first-class-tools", "notes-nope"],
        message: "names notes-nope",
        suggestion: "Name only these: notes-write, notes-plain, notes-spread, notes-both, notes-read, workspace-show",
    },
    Refused {
        // Exposed to the command line only.
        args: &["--plugins", "notes", "--first-class-tools", "notes-eval"],
        message: "names notes-eval",
        suggestion: "Name only these: notes-write",
    },
    Refused {
        args: &["--first-class-tools", "afd-call"],
        message: "names afd-call, which the MCP server always lists",
        suggestion: "workspace-show, workspace-doctor",
    },
    Refused {
        args: &[
            "--plugins",
            "notes",
            "--grant-access",
            "notes.records_write=",
        ],
        message: "--grant-access notes.records_write= is not <plugin>.<grant>=<access>",
        suggestion: "<plugin>.<grant>=<access>",
    },
    Refused {
        args: &["--first-class-tools", "workspace-show,workspace-show"],
        message: "names workspace-show twice",
        suggestion: "Name each tool once.",
    },
    Refused {
        args: &["--first-class-tools", "workspace-show,"],
        message: "--first-class-tools holds an empty name",
        suggestion: "single commas",
    },
];

#[tokio::test]
async fn each_option_is_refused_with_a_suggestion_and_nothing_written() {
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    for case in REFUSED {
        for dry_run in [false, true] {
            let mut args = vec!["init", "umbel-ws"];
            args.extend_from_slice(case.args);
            if dry_run {
                args.push("--dry-run");
            }
            let (code, refused) = umbel(home.path(), &args).await;
            assert_eq!(code, 1, "{args:?}: {refused}");
            let error = &refused["error"];
            assert_eq!(error["code"], "INVALID_INPUT", "{args:?}: {error}");
            let message = error["message"].as_str().unwrap();
            assert!(message.contains(case.message), "{args:?}: {message}");
            let suggestion = error["suggestion"].as_str().unwrap();
            assert!(
                suggestion.contains(case.suggestion),
                "{args:?}: {suggestion}"
            );
            assert!(!ws.exists(), "{args:?} wrote {}", ws.display());
        }
    }
}

/// A command a person decides on the person page is on MCP only where that page is served, so
/// `--first-class-tools` takes it only beside `--person-page` (#6277), and the workspace opens.
#[tokio::test]
async fn a_person_decided_tool_is_first_class_only_with_the_person_page() {
    let gated = || {
        manifest()
            + r#"
[[commands]]
name = "notes-approve"
description = "Approve a note."
effects = ["store-write"]
input_schema = { type = "object", properties = { space = { type = "string" } }, additionalProperties = false }
journal = { mode = "digest", keep = ["space"] }
confirm_prompt = "Approve it?"
confirm = "require-human"
confirm_preview = "notes-preview"
person = { cli = "terminal", mcp = "verified" }
expose = { mcp = true, agent = false, cli = true }

[[commands]]
name = "notes-preview"
description = "Show what an approval does."
effects = ["inspect"]
input_schema = { type = "object", properties = { space = { type = "string" } }, additionalProperties = false }
journal = { mode = "digest", keep = ["space"] }
expose = { mcp = false, agent = false, cli = true }
returns = { type = "object", properties = { preview = { type = "string" } }, required = ["preview"], additionalProperties = false }
"#
    };
    let configure =
        |builder: HostBuilder| builder.with_compiled(sdk(Notes::with_manifest(gated())));
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    let args = [
        "init",
        "umbel-ws",
        "--plugins",
        "notes",
        "--first-class-tools",
        "notes-approve",
    ];
    let (code, refused) = umbel_with(home.path(), &args, configure).await;
    assert_eq!(code, 1, "{refused}");
    let error = &refused["error"];
    assert_eq!(error["code"], "INVALID_INPUT", "{error}");
    let suggestion = error["suggestion"].as_str().unwrap();
    assert!(suggestion.contains("--person-page"), "{suggestion}");
    assert!(!ws.exists(), "a refused init wrote {}", ws.display());

    let mut paged = args.to_vec();
    paged.extend(["--person-page", "127.0.0.1:7421"]);
    let (code, written) = umbel_with(home.path(), &paged, configure).await;
    assert_eq!(code, 0, "{written}");
    configure(HostBuilder::open(&ws).unwrap()).seal().unwrap();
}

/// `--workspace` names the directory `init` creates, before or after the verb, as it does for
/// every other verb (#4134); given with a different positional `<DIR>`, `init` is refused and
/// writes nothing.
#[tokio::test]
async fn init_creates_the_workspace_that_workspace_names() {
    let home = tempfile::tempdir().unwrap();
    let cwd = home.path().join("cwd");
    std::fs::create_dir(&cwd).unwrap();

    for (args, made) in [
        (["--workspace", "../before", "init"], "before"),
        (["init", "--workspace", "../after"], "after"),
    ] {
        let (code, result) = umbel(&cwd, &args).await;
        assert_eq!(code, 0, "{args:?}: {result}");
        assert!(
            home.path().join(made).join("umbel.toml").is_file(),
            "{args:?} did not create the workspace in {made}"
        );
        assert_eq!(
            std::fs::read_dir(&cwd).unwrap().count(),
            0,
            "{args:?} wrote into the current directory"
        );
    }

    let (code, result) = umbel(&cwd, &["init", "../same", "--workspace", "../cwd/../same"]).await;
    assert_eq!(code, 0, "{result}");
    assert!(home.path().join("same/umbel.toml").is_file());

    let (code, result) = umbel(&cwd, &["init", "../one", "--workspace", "../two"]).await;
    assert_ne!(code, 0, "{result}");
    assert_eq!(result["error"]["code"], "INVALID_INPUT", "{result}");
    assert!(
        result["error"]["suggestion"]
            .as_str()
            .is_some_and(|text| text.contains("init <DIR>") && text.contains("--workspace <DIR>")),
        "{result}"
    );
    assert!(!home.path().join("one").exists() && !home.path().join("two").exists());
    assert_eq!(std::fs::read_dir(&cwd).unwrap().count(), 0);
}
