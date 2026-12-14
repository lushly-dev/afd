Reader: Author.

# Quickstart: build and load your first component plugin

This guide starts from an empty directory and takes you through installing Umbel, scaffolding a WebAssembly component plugin, building it for `wasm32-wasip2`, validating it with `plugin check`, enabling it in a workspace, calling its command, and seeing its skill in `skill list`.

Prerequisites: Rust (`rustup` with the `wasm32-wasip2` target installed).

These examples target the forthcoming `0.1.0-preview.1` archives. Until they are published, use a version and platform listed on the [releases page](https://github.com/lushly-dev/afd/releases). Windows archives start with this preview.

## 1. Install `umbel-first-party` and verify the archive

<!-- guide-walk: install -->
```sh
VERSION="${UMBEL_VERSION:-0.1.0-preview.1}"
TAG="umbel-v${VERSION}"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  TARGET="x86_64-unknown-linux-gnu" ;;
  Linux-aarch64) TARGET="aarch64-unknown-linux-gnu" ;;
  Darwin-*)      TARGET="universal-apple-darwin" ;;
esac
ARCHIVE="umbel-${VERSION}-${TARGET}.tar.gz"
curl -fsSLO "https://github.com/lushly-dev/afd/releases/download/${TAG}/${ARCHIVE}"
curl -fsSLO "https://github.com/lushly-dev/afd/releases/download/${TAG}/SHA256SUMS"
grep "  ${ARCHIVE}\$" SHA256SUMS | (command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -)
mkdir -p "${HOME}/.local/bin"
tar -xzf "${ARCHIVE}" -C "${HOME}/.local/bin" --strip-components=1 \
  "umbel-${VERSION}-${TARGET}/umbel-first-party" \
  "umbel-${VERSION}-${TARGET}/umbel-hook"
export PATH="${HOME}/.local/bin:${PATH}"
umbel-first-party --version
```

This installs the verified `umbel-first-party` binary and prints its version.

## 2. Create a workspace

<!-- guide-walk: run -->
```sh
umbel-first-party init ./ws
```

This creates `./ws/umbel.toml` with default space `main`.

## 3. Scaffold a component plugin

<!-- guide-walk: run -->
```sh
umbel-first-party plugin new kind=component id=greeter dir=./ws/plugins/greeter
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "id": "greeter",
    "kind": "component"
  }
}
```

This writes a standalone Rust plugin crate at `./ws/plugins/greeter` with `umbel-plugin.toml`, `src/lib.rs`, `schemas/`, `packs/starter/`, `skills/greeter-guide/`, and unit tests.

## 4. Run unit tests and build the `wasm32-wasip2` component

<!-- guide-walk: run -->
```sh
(cd ./ws/plugins/greeter && cargo test && cargo build --release --target wasm32-wasip2 --features component && cp target/wasm32-wasip2/release/umbel_plugin_greeter.wasm greeter.wasm)
```

This runs the in-memory `umbel_sdk::testing::TestCx` unit tests, compiles the component to WebAssembly, and places `greeter.wasm` where `umbel-plugin.toml` expects it.

## 5. Validate the plugin with `plugin check`

<!-- guide-walk: run -->
```sh
umbel-first-party plugin check path=./ws/plugins/greeter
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

This runs manifest, grant, schema, pack, skill, config, WIT import, and boot checks outside any workspace and reports `"healthy": true`.

## 6. Enable the plugin in `umbel.toml`

<!-- guide-walk: run -->
```sh
cat <<'EOF' >> ./ws/umbel.toml

[plugins]
enabled = ["greeter"]
EOF
umbel-first-party --workspace ./ws workspace doctor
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

Enabling `"greeter"` loads `./ws/plugins/greeter`, and `workspace doctor` confirms the workspace is healthy.

## 7. Call the plugin command

<!-- guide-walk: run -->
```sh
umbel-first-party --workspace ./ws call greeter-hello '{"name": "Ada"}'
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

The host executes the sandboxed WebAssembly component and returns its structured `CommandResult`.

## 8. Confirm the plugin's skill appears in `skill list`

<!-- guide-walk: run -->
```sh
umbel-first-party --workspace ./ws skill list
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "skills": [
      {
        "name": "greeter-guide",
        "origin": "plugin",
        "instance": "greeter"
      },
      {
        "name": "build-umbel-plugins",
        "origin": "host"
      }
    ]
  }
}
```

`skill list` lists `greeter-guide` (`origin: "plugin"`, `instance: "greeter"`) alongside the built-in host skills `setup-umbel` and `build-umbel-plugins` (`origin: "host"`).

## Next steps

- Read [Component plugins](component-plugins.md) to customize commands, packs, budgets, and unit tests.
- Read [Compiled plugins](compiled-plugins.md) if your plugin needs store grants (`content`, `documents`, `records`, `index`, `graph`, or `memory`).
- Read [Packs and skills](packs-and-skills.md) to override packs per space or export skills.
