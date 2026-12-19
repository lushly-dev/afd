---
'@lushly-dev/afd-server': minor
---

The new `createMcpServerFor` and `createMcpHandlerFor` take Zod Mini commands, alone or beside classic ones, with no cast ([#3104](https://github.com/lushly-dev/afd/issues/3104)). They are `createMcpServer` and `createMcpHandler` with the commands' type inferred: `getCommands()` returns them as that type, and `groupByFn` takes that type or `ZodCommandDefinition`, for the context and bootstrap tools the server adds. The new types `McpServerFor`, `McpServerOptionsFor` and `McpHandlerOptionsFor` name such a server and its options. Beside Mini commands a `taskStore` must accept them, as a `TaskStoreFor<AnyZodCommandDefinition>` (its call is a `TaskCallFor`) or the new `InMemoryAnyTaskStore`; a store that reads classic schemas does not compile there. `createMcpServer`, `createMcpHandler` and the existing types are unchanged and stay classic.
