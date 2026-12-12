//! The `plugin-new` templates (phase 1 section 10.2, phase 7 sections 5.3, 5.4 and 7.5),
//! embedded with `include_str!`.
//!
//! A template is a text file with `{{name}}` placeholders; [`render`] fills them for one plugin
//! and returns the files to write. Nothing here touches the disk.

use crate::plugins::PluginKind;

const BUILD_RS: &str = include_str!("shared/build.rs.tmpl");
const PACK_TOML: &str = include_str!("shared/pack.toml.tmpl");
const GREETING: &str = include_str!("shared/greeting.txt.tmpl");
const INPUT_SCHEMA: &str = include_str!("shared/hello.input.json.tmpl");
const OUTPUT_SCHEMA: &str = include_str!("shared/hello.output.json.tmpl");
const GITIGNORE: &str = include_str!("shared/gitignore.tmpl");
const COMPILED_TEST_RS: &str = include_str!("shared/test.rs.tmpl");
const COMMAND_SKILL: &str = include_str!("shared/skill-command.md.tmpl");
/// The host's own toolchain pin, so a scaffolded crate builds with the compiler the host does.
const HOST_TOOLCHAIN: &str = include_str!("../../rust-toolchain.toml");

const COMPILED_CARGO: &str = include_str!("compiled/Cargo.toml.tmpl");
const COMPILED_HOST_CARGO: &str = include_str!("compiled/host/Cargo.toml.tmpl");
const COMPILED_HOST_MAIN: &str = include_str!("compiled/host/main.rs.tmpl");
const COMPILED_MANIFEST: &str = include_str!("compiled/manifest.toml.tmpl");
const COMPILED_LIB: &str = include_str!("compiled/lib.rs.tmpl");
const COMPILED_README: &str = include_str!("compiled/README.md.tmpl");

const COMPONENT_BUILD_RS: &str = include_str!("component/build.rs.tmpl");
const COMPONENT_CARGO: &str = include_str!("component/Cargo.toml.tmpl");
const COMPONENT_MANIFEST: &str = include_str!("component/manifest.toml.tmpl");
const COMPONENT_LIB: &str = include_str!("component/lib.rs.tmpl");
const COMPONENT_TEST_RS: &str = include_str!("component/test.rs.tmpl");
const COMPONENT_README: &str = include_str!("component/README.md.tmpl");

const MOUNTED_CARGO: &str = include_str!("mounted/Cargo.toml.tmpl");
const MOUNTED_BUILD_RS: &str = include_str!("mounted/build.rs.tmpl");
const MOUNTED_MAIN: &str = include_str!("mounted/main.rs.tmpl");
const MOUNTED_MANIFEST: &str = include_str!("mounted/manifest.toml.tmpl");
const MOUNTED_README: &str = include_str!("mounted/README.md.tmpl");

const PACK_MANIFEST: &str = include_str!("pack/manifest.toml.tmpl");
const PACK_NOTES: &str = include_str!("pack/notes.txt.tmpl");
const PACK_SKILL: &str = include_str!("pack/skill.md.tmpl");
const PACK_README: &str = include_str!("pack/README.md.tmpl");

/// What a template fills in for one plugin.
pub(crate) struct Variables {
    /// The plugin id: `^[a-z][a-z0-9]{0,31}$`.
    pub id: String,
    /// Upstream Umbel release tag carried forward into compiled hosts (`umbel-v<version>`).
    pub release_tag: String,
    /// How a crate depends on `umbel-sdk` (default features): an inline TOML table.
    pub umbel_sdk: String,
    /// How a crate dev-depends on `umbel-sdk` (`testing` feature): an inline TOML table.
    pub umbel_sdk_testing: String,
    /// How a mounted server crate depends on `umbel-sdk` (`mounted` feature): an inline TOML table.
    pub umbel_sdk_mounted: String,
    /// How a compiled plugin dev-depends on `umbel` (`testkit` feature): an inline TOML table.
    pub umbel_testkit: String,
    /// How a compiled plugin's `host/` binary depends on `umbel`: an inline TOML table.
    pub umbel_host: String,
}

/// A file to write, relative to the plugin directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct File {
    pub path: String,
    pub content: String,
}

fn capitalized(id: &str) -> String {
    let mut chars = id.chars();
    chars
        .next()
        .map(|first| first.to_ascii_uppercase().to_string() + chars.as_str())
        .unwrap_or_default()
}

/// The toolchain channel of the host's `rust-toolchain.toml`.
fn host_channel() -> String {
    HOST_TOOLCHAIN
        .parse::<toml::Table>()
        .ok()
        .and_then(|table| {
            table
                .get("toolchain")?
                .get("channel")?
                .as_str()
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "stable".to_owned())
}

fn toolchain_file(component: bool) -> String {
    let mut text = format!(
        "[toolchain]\nchannel = \"{}\"\ncomponents = [\"clippy\", \"rustfmt\"]\nprofile = \"minimal\"\n",
        host_channel()
    );
    if component {
        text.push_str("targets = [\"wasm32-wasip2\"]\n");
    }
    text
}

fn fill(template: &str, variables: &Variables, pack_description: &str) -> String {
    let id = variables.id.as_str();
    let title = capitalized(id);
    let replacements = [
        ("{{id}}", id.to_owned()),
        ("{{title}}", title.clone()),
        ("{{crate}}", format!("umbel-plugin-{id}")),
        ("{{lib}}", format!("umbel_plugin_{id}")),
        ("{{type}}", format!("{title}Plugin")),
        ("{{upper}}", id.to_ascii_uppercase()),
        (
            "{{release_tag}}",
            variables.release_tag.escape_default().to_string(),
        ),
        ("{{umbel_sdk_testing}}", variables.umbel_sdk_testing.clone()),
        ("{{umbel_sdk_mounted}}", variables.umbel_sdk_mounted.clone()),
        ("{{umbel_sdk}}", variables.umbel_sdk.clone()),
        ("{{umbel_testkit}}", variables.umbel_testkit.clone()),
        ("{{umbel_host}}", variables.umbel_host.clone()),
        ("{{pack_description}}", pack_description.to_owned()),
    ];
    let mut text = template.to_owned();
    for (placeholder, value) in replacements {
        text = text.replace(placeholder, &value);
    }
    text
}

/// The files of a new plugin of `kind`, in the order they are written.
pub(crate) fn render(kind: PluginKind, variables: &Variables) -> Vec<File> {
    let id = variables.id.as_str();
    let command_pack = format!("Salutations {id}-hello uses.");
    let content_pack = "Starter content: replace it with your own.";
    let mut files: Vec<(String, String)> = Vec::new();
    let mut add = |path: String, template: &str, pack_description: &str| {
        files.push((path, fill(template, variables, pack_description)));
    };
    match kind {
        PluginKind::Compiled | PluginKind::Component => {
            let component = kind == PluginKind::Component;
            add(
                "Cargo.toml".into(),
                if component {
                    COMPONENT_CARGO
                } else {
                    COMPILED_CARGO
                },
                &command_pack,
            );
            add(
                "umbel-plugin.toml".into(),
                if component {
                    COMPONENT_MANIFEST
                } else {
                    COMPILED_MANIFEST
                },
                &command_pack,
            );
            add(
                "build.rs".into(),
                if component {
                    COMPONENT_BUILD_RS
                } else {
                    BUILD_RS
                },
                &command_pack,
            );
            add(
                "src/lib.rs".into(),
                if component {
                    COMPONENT_LIB
                } else {
                    COMPILED_LIB
                },
                &command_pack,
            );
            add(
                "tests/plugin.rs".into(),
                if component {
                    COMPONENT_TEST_RS
                } else {
                    COMPILED_TEST_RS
                },
                &command_pack,
            );
            if !component {
                add("host/Cargo.toml".into(), COMPILED_HOST_CARGO, &command_pack);
                add("host/src/main.rs".into(), COMPILED_HOST_MAIN, &command_pack);
            }
            add("packs/starter/pack.toml".into(), PACK_TOML, &command_pack);
            add(
                "packs/starter/data/greeting.txt".into(),
                GREETING,
                &command_pack,
            );
            add(
                format!("skills/{id}-guide/SKILL.md"),
                COMMAND_SKILL,
                &command_pack,
            );
            add(
                format!("schemas/{id}-hello.input.json"),
                INPUT_SCHEMA,
                &command_pack,
            );
            add(
                format!("schemas/{id}-hello.output.json"),
                OUTPUT_SCHEMA,
                &command_pack,
            );
            add(
                "README.md".into(),
                if component {
                    COMPONENT_README
                } else {
                    COMPILED_README
                },
                &command_pack,
            );
            add(".gitignore".into(), GITIGNORE, &command_pack);
            files.push(("rust-toolchain.toml".into(), toolchain_file(component)));
        }
        PluginKind::Mounted => {
            add("umbel-plugin.toml".into(), MOUNTED_MANIFEST, &command_pack);
            add("Cargo.toml".into(), MOUNTED_CARGO, &command_pack);
            add("build.rs".into(), MOUNTED_BUILD_RS, &command_pack);
            add("src/main.rs".into(), MOUNTED_MAIN, &command_pack);
            add("packs/starter/pack.toml".into(), PACK_TOML, &command_pack);
            add(
                "packs/starter/data/greeting.txt".into(),
                GREETING,
                &command_pack,
            );
            add(
                format!("schemas/{id}-hello.input.json"),
                INPUT_SCHEMA,
                &command_pack,
            );
            add(
                format!("schemas/{id}-hello.output.json"),
                OUTPUT_SCHEMA,
                &command_pack,
            );
            add("README.md".into(), MOUNTED_README, &command_pack);
            add(".gitignore".into(), GITIGNORE, &command_pack);
            files.push(("rust-toolchain.toml".into(), toolchain_file(false)));
        }
        PluginKind::Pack => {
            add("umbel-plugin.toml".into(), PACK_MANIFEST, content_pack);
            add("packs/starter/pack.toml".into(), PACK_TOML, content_pack);
            add(
                "packs/starter/data/notes.txt".into(),
                PACK_NOTES,
                content_pack,
            );
            add(
                format!("skills/{id}-guide/SKILL.md"),
                PACK_SKILL,
                content_pack,
            );
            add("README.md".into(), PACK_README, content_pack);
        }
    }
    files
        .into_iter()
        .map(|(path, content)| File { path, content })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{MANIFEST_VERSION, Manifest};

    fn path_variables() -> Variables {
        Variables {
            id: "notes".to_owned(),
            release_tag: "umbel-v0.1.0-preview.0".to_owned(),
            umbel_sdk: "{ path = \"/x/sdk\" }".to_owned(),
            umbel_sdk_testing: "{ path = \"/x/sdk\", features = [\"testing\"] }".to_owned(),
            umbel_sdk_mounted: "{ path = \"/x/sdk\", features = [\"mounted\"] }".to_owned(),
            umbel_testkit: "{ path = \"/x\", default-features = false, features = [\"testkit\"] }"
                .to_owned(),
            umbel_host: "{ path = \"/x\", default-features = false, features = [\"cli\", \"store-embedded\", \"component\", \"mounted\"] }".to_owned(),
        }
    }

    fn tag_variables() -> Variables {
        let tag = "umbel-v0.1.0-preview.0";
        Variables {
            id: "notes".to_owned(),
            release_tag: tag.to_owned(),
            umbel_sdk: format!(
                "{{ git = \"https://github.com/lushly-dev/afd\", tag = \"{tag}\" }}"
            ),
            umbel_sdk_testing: format!(
                "{{ git = \"https://github.com/lushly-dev/afd\", tag = \"{tag}\", features = [\"testing\"] }}"
            ),
            umbel_sdk_mounted: format!(
                "{{ git = \"https://github.com/lushly-dev/afd\", tag = \"{tag}\", features = [\"mounted\"] }}"
            ),
            umbel_testkit: format!(
                "{{ git = \"https://github.com/lushly-dev/afd\", tag = \"{tag}\", default-features = false, features = [\"testkit\"] }}"
            ),
            umbel_host: format!(
                "{{ git = \"https://github.com/lushly-dev/afd\", tag = \"{tag}\", default-features = false, features = [\"cli\", \"store-embedded\", \"component\", \"mounted\"] }}"
            ),
        }
    }

    #[test]
    fn no_placeholder_survives_and_every_manifest_uses_current_version() {
        for kind in [
            PluginKind::Compiled,
            PluginKind::Component,
            PluginKind::Mounted,
            PluginKind::Pack,
        ] {
            let files = render(kind, &path_variables());
            for file in &files {
                assert!(
                    !file.content.contains("{{"),
                    "{kind}: {} has an unfilled placeholder",
                    file.path
                );
            }
            let manifest = files
                .iter()
                .find(|file| file.path == "umbel-plugin.toml")
                .expect("every kind writes a manifest");
            let parsed = Manifest::parse(&manifest.content, "umbel-plugin.toml")
                .unwrap_or_else(|error| panic!("{kind}: {}", error.message()));
            assert_eq!(parsed.manifest_version, MANIFEST_VERSION, "{kind}");
            assert_eq!(parsed.plugin.kind, kind);
            assert_eq!(parsed.plugin.id, "notes");
        }
    }

    #[test]
    fn no_template_writes_an_unpinned_git_dependency() {
        for kind in [
            PluginKind::Compiled,
            PluginKind::Component,
            PluginKind::Mounted,
            PluginKind::Pack,
        ] {
            let files = render(kind, &tag_variables());
            for file in files.iter().filter(|f| f.path.ends_with("Cargo.toml")) {
                let table: toml::Table = file
                    .content
                    .parse()
                    .unwrap_or_else(|err| panic!("{kind} {}: invalid TOML: {err}", file.path));
                for section in ["dependencies", "dev-dependencies", "build-dependencies"] {
                    let Some(deps) = table.get(section).and_then(toml::Value::as_table) else {
                        continue;
                    };
                    for (name, spec) in deps {
                        if let Some(dep) = spec.as_table()
                            && dep.contains_key("git")
                        {
                            assert!(
                                dep.get("tag").and_then(toml::Value::as_str).is_some()
                                    || dep.get("rev").and_then(toml::Value::as_str).is_some(),
                                "{kind} {} [{section}] {name} has an unpinned git dependency",
                                file.path
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn component_template_writes_one_manifest_and_needs_no_host_crate() {
        let files = render(PluginKind::Component, &tag_variables());
        assert!(
            files.iter().any(|f| f.path == "umbel-plugin.toml"),
            "component template writes umbel-plugin.toml"
        );
        assert!(
            !files.iter().any(|f| f.path == "manifests/compiled.toml"),
            "component template must not write a duplicate compiled manifest"
        );
        let cargo = files
            .iter()
            .find(|f| f.path == "Cargo.toml")
            .expect("component Cargo.toml");
        let table: toml::Table = cargo.content.parse().unwrap();
        assert!(
            table
                .get("dev-dependencies")
                .and_then(toml::Value::as_table)
                .and_then(|deps| deps.get("umbel"))
                .is_none(),
            "component scaffold must use umbel_sdk::testing, not umbel"
        );
    }

    #[test]
    fn compiled_template_writes_host_binary_and_readme_mentions_lockfile() {
        let files = render(PluginKind::Compiled, &tag_variables());
        assert!(files.iter().any(|f| f.path == "host/Cargo.toml"));
        let host_main = files
            .iter()
            .find(|f| f.path == "host/src/main.rs")
            .expect("host/src/main.rs");
        assert!(
            host_main
                .content
                .contains(".with_release_tag(\"umbel-v0.1.0-preview.0\")"),
            "generated host must carry forward the upstream Umbel release tag"
        );
        let escaped = render(
            PluginKind::Compiled,
            &Variables {
                release_tag: "umbel-v0.1.0-\"quoted\"\\tag".to_owned(),
                ..tag_variables()
            },
        );
        let escaped_main = escaped
            .iter()
            .find(|f| f.path == "host/src/main.rs")
            .expect("host/src/main.rs");
        assert!(
            escaped_main
                .content
                .contains(r#".with_release_tag("umbel-v0.1.0-\"quoted\"\\tag")"#),
            "release_tag must be escaped as a Rust string literal: {}",
            escaped_main.content
        );
        for kind in [
            PluginKind::Compiled,
            PluginKind::Component,
            PluginKind::Mounted,
        ] {
            let rendered = render(kind, &tag_variables());
            let readme = rendered
                .iter()
                .find(|f| f.path == "README.md")
                .expect("README.md");
            assert!(
                readme.content.contains("Cargo.lock"),
                "{kind} README must remind the author to commit Cargo.lock"
            );
            let gitignore = rendered
                .iter()
                .find(|f| f.path == ".gitignore")
                .expect(".gitignore");
            assert!(
                !gitignore.content.contains("Cargo.lock"),
                "{kind} .gitignore must not ignore Cargo.lock"
            );
        }
    }

    #[test]
    fn the_toolchain_is_the_hosts() {
        assert!(
            host_channel()
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit())
        );
        assert!(toolchain_file(true).contains("wasm32-wasip2"));
        assert!(!toolchain_file(false).contains("wasm32-wasip2"));
    }
}
