---
status: implemented in TypeScript
author: AFD contributors
created: 2026-12-16
---

# Ask for missing input and offer undo

The [December 16 decision](https://github.com/lushly-dev/afd/issues/552) extends
[MCP confirmations](../mcp-confirmations/STATUS.md). These are optional
TypeScript SDK conveniences. The shared result and confirmation contracts stay unchanged.

1. **Finish an incomplete call.** With confirmations enabled, a command can list
   non-sensitive required fields in `elicitInput`. After admission, ask a form-capable
   client once for just the absent scalar fields. Leave supplied values, defaults,
   unrelated validation errors and unsupported forms alone. Bind the answer to the
   command, supplied input, field set, principal and deadline. Only an exact accepted
   answer can fill the gaps. Decline or cancellation ends the call.
2. **Decide on the complete action.** Check scopes again and use the ordinary confirmation,
   validation and approval paths for the completed input. A form answer supplies data.
   Keep it separate from consent. Leave secret commands, host verification, tasks,
   batch and pipeline calls on their existing paths.
3. **Undo a successful call.** A caller can opt into `McpClient.callWithUndo` and name
   the expected inverse. Ask through its elicitation handler only after success with
   a matching `undoCommand`. Only an explicit yes starts one fresh MCP call with
   `undoArgs`, subject to its own gates. Return the original result and any inverse
   result separately. Never replay the original to offer undo.

Exercise each choice over MCP, including changed input, malformed replies and refusal.
The scenario runner cannot drive individual MCP form rounds. There are no new commands.
Ports can follow separately. [Atomic batch rollback](https://github.com/lushly-dev/afd/issues/276)
and shared task stores are outside this work.
