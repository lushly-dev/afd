//! `skill-list`: every skill the host and loaded plugins ship.
//!
//! Host skills hold no workspace data, so every caller sees them in every space and every
//! `auth.mode`. In a hosted mode a caller other than the operator is listed only the plugin
//! skills of instances that serve a space it reads (phase 5 section 9.4), as `plugin-list` lists
//! the instances.

use super::{Builtin, empty_input, expose_everywhere_but_the_palette};
use crate::plugins::{LoadedPlugins, SkillOrigin};
use crate::workspace::Workspace;
use afd::{
    CommandContext, CommandDefinition, CommandHandler, CommandResult, JsonSchema, JsonSchemaType,
    success,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

struct Handler {
    workspace: Arc<Workspace>,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
        let loaded = self.loaded.get().cloned().unwrap_or_default();
        let listed = crate::access::listed_spaces(self.workspace.config(), &context);
        let skills: Vec<Value> = loaded
            .skills
            .iter()
            .filter(|skill| match &skill.origin {
                SkillOrigin::Host => true,
                SkillOrigin::Plugin { instance, .. } => {
                    loaded.instance(instance).is_some_and(|inst| {
                        super::plugin_list::visible_instance(inst, listed.as_deref())
                    })
                }
            })
            .map(|skill| match &skill.origin {
                SkillOrigin::Host => json!({
                    "name": skill.name,
                    "description": skill.description(),
                    "origin": "host",
                    "version": skill.version,
                    "uri": skill.uri(),
                    "digest": skill.digest(),
                    "files": skill.files.len(),
                }),
                SkillOrigin::Plugin { instance, plugin } => json!({
                    "name": skill.name,
                    "description": skill.description(),
                    "origin": "plugin",
                    "instance": instance,
                    "plugin": plugin,
                    "version": skill.version,
                    "uri": skill.uri(),
                    "digest": skill.digest(),
                    "files": skill.files.len(),
                }),
            })
            .collect();
        success(json!({ "skills": skills }))
    }
}

fn string_schema(description: &str) -> JsonSchema {
    JsonSchema {
        schema_type: Some(JsonSchemaType::String),
        description: Some(description.to_owned()),
        ..JsonSchema::default()
    }
}

fn returns_schema() -> JsonSchema {
    let mut item_properties = HashMap::new();
    item_properties.insert("name".to_owned(), string_schema("Skill name."));
    item_properties.insert(
        "description".to_owned(),
        string_schema("Skill description from SKILL.md frontmatter."),
    );
    item_properties.insert(
        "origin".to_owned(),
        JsonSchema {
            schema_type: Some(JsonSchemaType::String),
            description: Some(
                "Whether the skill is shipped by the host binary (\"host\") or by a plugin (\"plugin\")."
                    .to_owned(),
            ),
            enum_values: Some(vec![json!("host"), json!("plugin")]),
            ..JsonSchema::default()
        },
    );
    item_properties.insert(
        "instance".to_owned(),
        string_schema("Plugin instance id; present only when origin is \"plugin\"."),
    );
    item_properties.insert(
        "plugin".to_owned(),
        string_schema("Plugin id; present only when origin is \"plugin\"."),
    );
    item_properties.insert(
        "version".to_owned(),
        string_schema("Host binary version (for \"host\") or plugin version (for \"plugin\")."),
    );
    item_properties.insert(
        "uri".to_owned(),
        string_schema("Skill URI (`skill://<name>/SKILL.md`)."),
    );
    item_properties.insert(
        "digest".to_owned(),
        string_schema("SHA-256 digest of SKILL.md (`sha256:...`)."),
    );
    item_properties.insert(
        "files".to_owned(),
        JsonSchema {
            schema_type: Some(JsonSchemaType::Integer),
            description: Some("Number of files in the skill.".to_owned()),
            minimum: Some(1.0),
            ..JsonSchema::default()
        },
    );
    let item = JsonSchema {
        schema_type: Some(JsonSchemaType::Object),
        description: Some("One skill shipped by the host or a loaded plugin.".to_owned()),
        required: Some(vec![
            "name".to_owned(),
            "description".to_owned(),
            "origin".to_owned(),
            "version".to_owned(),
            "uri".to_owned(),
            "digest".to_owned(),
            "files".to_owned(),
        ]),
        properties: Some(item_properties),
        ..JsonSchema::default()
    };
    let mut properties = HashMap::new();
    properties.insert(
        "skills".to_owned(),
        JsonSchema {
            schema_type: Some(JsonSchemaType::Array),
            description: Some(
                "Skills shipped by the host and loaded plugins visible to the caller.".to_owned(),
            ),
            items: Some(Box::new(item)),
            ..JsonSchema::default()
        },
    );
    JsonSchema {
        schema_type: Some(JsonSchemaType::Object),
        description: Some(
            "skills (name, description, origin, instance, plugin, version, uri, digest, files)"
                .to_owned(),
        ),
        required: Some(vec!["skills".to_owned()]),
        properties: Some(properties),
        ..JsonSchema::default()
    }
}

/// `skill-list`.
pub(crate) fn skill_list(
    workspace: Arc<Workspace>,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
) -> Builtin {
    let definition = CommandDefinition::new(
        "skill-list",
        "Every skill the host and loaded plugins ship: name, description, origin, instance (for plugins), URI, the digest of SKILL.md and the file count",
        vec![],
        Handler { workspace, loaded },
    )
    .with_category("plugins")
    .with_returns(returns_schema())
    .with_expose(expose_everywhere_but_the_palette());
    Builtin {
        definition,
        schema: empty_input(),
    }
}
