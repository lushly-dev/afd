---
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-testing": minor
---

### Added

- **`createDirectRegistry`, `createAppCallRegistry`, `MockMcpServer` and `createMockServer` take Zod Mini commands without a cast** (#1514). They accept the new `AnyZodCommandDefinition`, a `ZodCommandDefinition` on either Zod, so a `defineCommandWithSchema` command on `zod/mini` type-checks with its handler's input still inferred. `ZodCommandDefinition` with no type arguments still reads as classic Zod, so code that calls `inputSchema.safeParse` is unaffected.
