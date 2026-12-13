Reader: Author.

# Compiled plugins

A compiled plugin is a Rust crate linked directly into your own host binary (`umbel-<id>`). It runs in-process with the host's privileges: grants are enforced as API discipline and deployer allow-list policy, not a sandbox.

## When to choose a compiled plugin

Use `kind = "compiled"` when your plugin needs any capability unavailable to protocol 1 WebAssembly components:

- Store grants (`content`, `documents`, `records`, `index`, `graph`, `memory`, and their `*_write` pairs — see the [Grants reference](reference/grants.md)).
- Declared record lanes (`[[records]]`), per-command `journal` policies (`mode = "digest"`), `confirm = "require-human"` / `person` gates, `task = "optional"`, or top-level server `instructions`.
- A compiled connector that reads external sources and writes into Umbel stores (see [Connectors](connectors.md)).

## Scaffold and workspace layout

`plugin new kind=compiled` generates a Cargo workspace with two crates:

1. Root crate (`umbel-plugin-<id>`): your `umbel_sdk::Plugin` implementation, `umbel-plugin.toml`, schemas, packs, skills, and `TestHost` integration tests.
2. Host binary crate (`host/`, binary `umbel-<id>`): a thin wrapper calling `umbel::cli::run_main` with `.with_compiled(umbel::plugins::sdk(...))`, `.with_server_identity(...)`, and `.with_release_tag(...)`.

<!-- guide-walk: run -->
```sh
umbel-first-party plugin new kind=compiled id=ledger dir=./ledger
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "id": "ledger",
    "kind": "compiled"
  }
}
```

This creates `./ledger` with both the plugin library crate and the `host/` binary crate.

## Test with `TestHost` and check via your host binary

Compiled plugins use `umbel::testkit::TestHost` (behind `umbel`'s `testkit` dev-dependency) to test commands, packs, skills, MCP, HTTP, and replay in-process. Build your host binary and run `plugin check` through it (because `umbel-first-party` does not compile in your third-party plugin):

<!-- guide-walk: run -->
```sh
(cd ./ledger && cargo test -p umbel-plugin-ledger && cargo build -p umbel-ledger)
```

`cargo test` runs the in-process `TestHost` suite and `cargo build` links your custom `umbel-ledger` host binary.

<!-- guide-walk: run -->
```sh
./ledger/target/debug/umbel-ledger plugin check path=./ledger
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "healthy": true
  }
}
```

`./ledger/target/debug/umbel-ledger plugin check` validates the manifest and boots your compiled plugin outside any workspace.

## Enable and call from your host binary

Point a workspace at `source = "compiled:<id>"` (plus any required write-grant `allow` lists) and run commands with your compiled binary:

<!-- guide-walk: run -->
```sh
./ledger/target/debug/umbel-ledger init ./ledger-ws
cat <<'EOF' >> ./ledger-ws/umbel.toml

[plugins]
enabled = ["ledger"]

[plugins.ledger]
source = "compiled:ledger"
EOF
./ledger/target/debug/umbel-ledger --workspace ./ledger-ws call ledger-hello '{"name": "Ada"}'
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "greeting": "Hello, Ada!"
  }
}
```

Your custom `umbel-ledger` binary loads `compiled:ledger` and executes `ledger-hello`.

## Two compiled plugin styles

Umbel supports two ways to implement a compiled plugin:

1. **`umbel_sdk::Plugin` wrapped with `umbel::plugins::sdk(...)` (default):** Synchronous `handle(&self, name, input, cx: &mut Cx) -> Outcome`. The same implementation compiles cleanly against `umbel-sdk` alone, tests with `TestCx` or `TestHost`, and can move to `kind = "component"` later if it uses only core grants.
2. **`umbel::plugins::CompiledPlugin` directly:** Gives async `CommandHandler` registration, custom `CommandDefinition` hooks, and direct access to `umbel::plugins::Services` and `CallServices`. Reach for `CompiledPlugin` directly only when a command genuinely needs async I/O or host-level command definitions that `umbel_sdk::Plugin` does not expose.
