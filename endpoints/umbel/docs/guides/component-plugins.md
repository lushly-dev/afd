Reader: Author.

# Component plugins (`wasm32-wasip2`)

A component plugin is a WebAssembly component compiled for `wasm32-wasip2` and loaded directly by `umbel-first-party` inside a Wasmtime sandbox. It has no network access, no direct filesystem access, no environment variables, and no state kept between calls.

## WIT world and protocol 1 grants

Components target WIT world `umbel:plugin/plugin@1.1.0` (the host also loads components built against `1.0.0`). In protocol 1, a component may declare only the six core grants:

- `config` — read the instance's validated configuration (`cx.config()`).
- `log` — write structured host logs (`cx.log(...)`, capped at 64 KiB per call).
- `packs` — read files from this plugin's own packs and per-space overrides (`cx.pack_read(...)`, capped at 16 MiB per call).
- `events` — read space event streams visible to the caller (`cx.events_read(...)`).
- `clock` — read `cx.now_ms()` from the host clock.
- `random` — draw host-journaled random bytes (`cx.random_bytes(...)`; never use them for secrets because the journal records them).

Store grants (`content`, `documents`, `records`, `index`, `graph`, `memory`, and their `*_write` pairs) belong to compiled plugins only in protocol 1. If a component declares a store grant, `plugin check` refuses it in the `grants` check before `boot`. See the [Grants reference](reference/grants.md).

## Single manifest and `umbel-sdk`

`plugin new kind=component` writes one manifest on disk, `umbel-plugin.toml`, with `kind = "component"` and `[component] path = "<id>.wasm"`. A tiny `build.rs` derives the native test manifest in `OUT_DIR` at compile time, so you maintain a single manifest file.

Implement `umbel_sdk::Plugin` and export the component behind the `component` feature:

```rust
#[cfg(feature = "component")]
umbel_sdk::export_component!(MyPlugin);
```

## Unit testing with `umbel_sdk::testing`

Add `umbel-sdk` with `features = ["testing"]` in `[dev-dependencies]` (already wired by the scaffold). Unit tests run natively with `cargo test` using `TestCx` — no host binary or `wasm32-wasip2` build needed during fast iteration:

<!-- guide-walk: run -->
```sh
umbel-first-party plugin new kind=component id=compdemo dir=./compdemo
(cd ./compdemo && cargo test)
```

This scaffolds a component crate and runs its in-memory `TestCx` unit tests natively.

## Per-call budgets and output budgets

The host enforces two kinds of budgets on every component call:

1. **Sandbox execution limits** (`fuel`, `memory_mb`, `timeout_ms` under `[plugins.<id>]` in `umbel.toml`): exhausting any limit stops the call with `PLUGIN_LIMIT_EXCEEDED` and `details.limit` naming the limit.
2. **Command output budgets** (`output_budget = { default_bytes = ..., max_bytes = ... }` on `[[commands]]` in `umbel-plugin.toml`): under world `1.1.0`, a command reads the caller's requested byte budget from `cx.call().output_budget` and trims its payload to fit.

## Journal declarations a component cannot set

In protocol 1, a component plugin cannot declare per-command `journal` modes (such as `journal = { mode = "digest", keep = [...] }`), `confirm = "require-human"`, `person`, `task`, `[[records]]`, or top-level `instructions`. Those require a compiled plugin (see the [Manifest reference](reference/manifest.md)).

## Building and checking the component

Build the `.wasm` component with `--target wasm32-wasip2 --features component`, copy it beside `umbel-plugin.toml`, and validate it with `plugin check`:

<!-- guide-walk: run -->
```sh
(cd ./compdemo && cargo build --release --target wasm32-wasip2 --features component && cp target/wasm32-wasip2/release/umbel_plugin_compdemo.wasm compdemo.wasm)
umbel-first-party plugin check path=./compdemo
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

`plugin check` inspects the `.wasm` component's WIT imports against `[[grants]]` (`PLUGIN_IMPORT_DENIED` if an undeclared interface is imported) and boots it inside a temporary host.

## Other languages

Any language that compiles to `wasm32-wasip2` and implements the WIT world `umbel:plugin/plugin@1.1.0` (shipped in `umbel-sdk`'s `wit/` directory) can run as an Umbel component using `wit-bindgen`. Toolchains such as `componentize-py` (Python) and `jco` (JavaScript/TypeScript) target the same Component Model ABI, though only Rust (`umbel-sdk`) is tested by Umbel's CI today.
