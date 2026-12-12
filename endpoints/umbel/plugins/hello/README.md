# hello

The reference plugin for AFD Umbel (`umbel-plugin-hello`): one command (`hello-greet`), one pack
(`greetings`), and one skill ([`hello-guide`](skills/hello-guide/SKILL.md)), written once against
`umbel-sdk` in [`src/lib.rs`](src/lib.rs) and built three ways:

- **Compiled** into a host binary (`compiled:hello`)
- **WebAssembly component** (`hello.wasm`, target `wasm32-wasip2`)
- **Mounted stdio MCP server** (`hello-mcp`)

## Build and check as a WebAssembly component

[`umbel-plugin.toml`](umbel-plugin.toml) at this directory's root matches
[`manifests/component.toml`](manifests/component.toml) (`manifest_version = 9`, `protocol = 1`,
`[component] path = "hello.wasm"`), so this directory can be checked directly once the component is
built and copied into place.

From the repository root, build the component (requires the `wasm32-wasip2` target):

```sh
cd endpoints/umbel
cargo build --locked --release --target wasm32-wasip2 -p umbel-plugin-hello --features component
cd ../..
```

Still from the repository root, copy the built component to
`endpoints/umbel/plugins/hello/hello.wasm` (if `CARGO_TARGET_DIR` is set, copy from that target
directory instead of `endpoints/umbel/target`):

Unix (`sh` / `bash` / `zsh`):

```sh
cp endpoints/umbel/target/wasm32-wasip2/release/umbel_plugin_hello.wasm endpoints/umbel/plugins/hello/hello.wasm
```

Windows (PowerShell):

```powershell
Copy-Item endpoints\umbel\target\wasm32-wasip2\release\umbel_plugin_hello.wasm endpoints\umbel\plugins\hello\hello.wasm
```

Check the plugin directory from the repository root:

```sh
umbel plugin check path=endpoints/umbel/plugins/hello
```

With a host binary that still requires an active workspace, initialize a scratch workspace directory
first and pass `--workspace <dir>`:

```sh
umbel --workspace <dir> init
umbel --workspace <dir> plugin check path=endpoints/umbel/plugins/hello
```

`hello.wasm` is listed in [`.gitignore`](.gitignore) so local checks do not dirty git status.
Remove the copied `hello.wasm` when you are done testing, and never commit a `.wasm` binary.

## Other build forms

- **Compiled** ([`manifests/compiled.toml`](manifests/compiled.toml)): link the crate into a host
  binary with `umbel::plugins::sdk(umbel_plugin_hello::plugin())` and enable `source = "compiled:hello"`.
  [`build.rs`](build.rs) embeds `packs/`, `skills/`, and `schemas/` into the library via
  `umbel_sdk::build::embed_assets`.
- **Mounted** ([`manifests/mounted.toml`](manifests/mounted.toml)): build the
  [`hello-mcp`](src/bin/hello-mcp.rs) stdio MCP server (`umbel_sdk::serve_mounted`) from
  `endpoints/umbel`:

  ```sh
  cargo build --locked --release -p umbel-plugin-hello --features mounted --bin hello-mcp
  ```

  Place the binary at `bin/hello-mcp` inside the plugin directory (matching `manifests/mounted.toml`).

When laying out a standalone plugin directory (for example `plugins/hello/` inside a workspace),
include all three asset directories (`packs/`, `skills/`, and `schemas/`) alongside the matching
manifest and binary:

- **Component form:** copy [`umbel-plugin.toml`](umbel-plugin.toml) (same as
  [`manifests/component.toml`](manifests/component.toml)) and the built `hello.wasm`.
- **Mounted form:** copy [`manifests/mounted.toml`](manifests/mounted.toml) as `umbel-plugin.toml`
  and the built `bin/hello-mcp`.
