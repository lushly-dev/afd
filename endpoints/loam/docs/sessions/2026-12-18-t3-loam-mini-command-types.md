# Pass Loam's app commands without casts to classic Zod

- Date: 2026-12-18
- Area: every other area
- Branch: `t3/loam-mini-command-types` (Refs [#3104](https://github.com/lushly-dev/afd/issues/3104))

Loam's half of [#3104](https://github.com/lushly-dev/afd/issues/3104), after the server's in
[#5397](https://github.com/lushly-dev/afd/pull/5397). Types only.

- **Casts removed:** the five paths the issue names no longer cast their commands to the classic
  `ZodCommandDefinition`. Three build them on Zod Mini (`app-commands.ts`, `operations.ts`,
  `port-refusals.ts`) and two on classic Zod (`definitions.ts`, `mounted.ts`).
- **Types widened:** what those commands flow through takes `AnyZodCommandDefinition`: the
  registries, `KernelMcpOptions.commands`, the late commands' wrappers, `ServerKernel.mcp()` and the
  host's `hostedCommands`.
- **Factory:** the host serves them with `createMcpHandlerFor`. Which commands are exposed, and the
  filters that decide it, did not change.
- **Left alone:** the kernel's other casts to `ZodCommandDefinition`, which the issue does not name.

On 2026-12-18 the typecheck of every package that depends on the kernel passed, as did the kernel's
and identity's suites (2,803 and 301 tests). Apart from the factory's name, each changed file's
JavaScript, compiled without its types, matched `main`'s.
