# MCP input and undo

The TypeScript SDK implements the [proposal](proposal.md) approved on
[December 16, 2026](https://github.com/lushly-dev/afd/issues/552).
Commands can opt into forms for missing input. Clients can offer a known
inverse after success. Each action keeps its own confirmation and approval.

The [earlier phases](../mcp-confirmations/STATUS.md) and the shared contract
are unchanged. Other SDKs can add these conveniences independently.
[Batch rollback](https://github.com/lushly-dev/afd/issues/276) remains separate.
