//! MCP annotations on `CommandRegistry::get_tool` (`spec/command-metadata.md`).

use afd::{
    success, CommandContext, CommandDefinition, CommandHandler, CommandRegistry, CommandResult,
};
use async_trait::async_trait;
use serde_json::{json, Value};

struct Noop;

#[async_trait]
impl CommandHandler for Noop {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(json!({}))
    }
}

#[test]
fn tri_state_mutation_controls_annotations() {
    let registry = CommandRegistry::new();
    let mut purge = CommandDefinition::new("todo-purge", "Delete all", vec![], Noop);
    purge.mutation = Some(true);
    registry.register(purge).unwrap();
    registry
        .register(CommandDefinition::new("todo-list", "List", vec![], Noop).with_mutation(false))
        .unwrap();
    registry
        .register(CommandDefinition::new(
            "todo-ping",
            "Unset mutation",
            vec![],
            Noop,
        ))
        .unwrap();

    let purge_tool = registry.get_tool("todo-purge").unwrap();
    assert_eq!(
        purge_tool["annotations"],
        json!({ "readOnlyHint": false, "destructiveHint": false })
    );
    assert_eq!(purge_tool["_meta"]["mutation"], json!(true));

    let list_tool = registry.get_tool("todo-list").unwrap();
    assert_eq!(list_tool["annotations"], json!({ "readOnlyHint": true }));
    assert_eq!(list_tool["_meta"]["mutation"], json!(false));

    // Unset `mutation` claims nothing.
    let ping_tool = registry.get_tool("todo-ping").unwrap();
    assert!(ping_tool.get("annotations").is_none());
    assert!(ping_tool
        .get("_meta")
        .and_then(|meta| meta.get("mutation"))
        .is_none());
}

#[test]
fn destructive_sets_destructive_hint() {
    let registry = CommandRegistry::new();
    registry
        .register(
            CommandDefinition::new("todo-clear", "Delete every todo", vec![], Noop)
                .as_mutation()
                .with_destructive(true)
                .with_confirm_prompt("Delete every todo?")
                .with_undoable(false),
        )
        .unwrap();

    assert_eq!(
        registry.get_tool("todo-clear").unwrap()["annotations"],
        json!({ "readOnlyHint": false, "destructiveHint": true })
    );
    let command = registry.get("todo-clear").unwrap();
    assert_eq!(command.destructive, Some(true));
    assert_eq!(
        command.confirm_prompt.as_deref(),
        Some("Delete every todo?")
    );
    assert_eq!(command.undoable, Some(false));
}
