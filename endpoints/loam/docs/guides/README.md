# Loam guides

Reader: **Both** (app authors, deployers, and desktop operators).

Loam is an application shell for AFD applications: one chrome, one Violet design system, and one TypeScript kernel running across three hosts — a static site (`--host static`), a hosted team server (`loam-host`), and a Tauri desktop application (`loam-desktop`). Every capability is a command before any custom UI exists, so people, agents, tests, and automations drive the shell the same way.

> **Quarantine note (D112):** Every `@lushly-dev/loam-*` package is currently `private: true` and not yet published to npm. Repository guides use `--dep-spec "link:${LOAM_PACKAGES}/{unit}"` (or `workspace:*` inside the monorepo) against your built workspace packages.

## Choose your app shape

| Shape | Authoring place | When to pick it | Trust & isolation | Starting point |
| --- | --- | --- | --- | --- |
| **Builder app** | Inside Loam (**New app** on the rail) | Personal or team tool built conversationally with zero local toolchain | Dedicated worker on second origin (`runtime = "worker"`, v5 allow-list, `ARTIFACT_GRANTS`) | [Quickstart: builder](quickstart-builder.md) |
| **Worker view** | Git repository (`--kind view --runtime worker`) | Outside-authored or portable v5 app with a sandboxed UI and version-controlled source | Dedicated worker on `sandbox/renderer/`, no DOM/network/`eval` | [App kinds](app-kinds.md#1-worker-view-runtime--worker) |
| **Frame view** | Git repository (`--kind view --runtime frame`) | Deployer-authored first-party app needing full HTML/CSS inside a second-origin iframe (retains WebRTC, D185; use Worker view for outside authors, D189) | Single-file HTML (`dist/handlers.html`, `dist/main.html`) on `sandbox_origin` | [App kinds](app-kinds.md#2-frame-view-runtime--frame) |
| **Native app** | Git repository (`--kind native`) | First-party or deployer-trusted app needing custom elements and rich Violet surfaces | ES module (`dist/native.js`) in the shell page with scoped custom element registry | [Quickstart: repository app](quickstart-app.md) |
| **Mounted server** | Git repository (`--kind mounted`) | Existing or external MCP server (HTTP or desktop stdio) surfaced inside Loam | Explicit command exposure, untrusted content labels, held confirmation previews | [App kinds](app-kinds.md#4-mounted-server-kind--mounted) |
| **Desktop plugin** | Git repository (`loam-plugin.toml`) | Bundle one or more packed apps and an optional local engine into `.loam-plugin` | Managed install via `loam-desktop plugin install`, SHA-256 checks, `/health` proof | [Plugins and desktop](plugins-and-desktop.md) |

## Reading order

### For app authors

1. [Quickstart: build a repository app](quickstart-app.md) — scaffold, add a state-changing command, test with `createAppTestKernel` and `replay()`, pack, write a static deployment, and run it.
2. [Quickstart: build an app in Loam's builder](quickstart-builder.md) — create, check, preview, publish to self, and export a v5 worker app without leaving the shell.
3. [App kinds](app-kinds.md) — compare worker views, frame views, native apps, and mounted MCP servers.
4. [Surfaces and compositions](surfaces-and-compositions.md) — start on the console, grow into surfaces, batch review, overlays, settings, keybindings, and Violet tokens.
5. [Documents and automations](documents-and-automations.md) — v5 kit document types (`text`/`table`), custom editors, references, embeds, app events, and automations.
6. [Testing and affordance grading](testing-and-affordance.md) — `createAppTestKernel`, deterministic `replay()`, AFD scenarios, and `gradeAffordance`.
7. [Plugins and desktop](plugins-and-desktop.md) — bundle apps and local engines as `.loam-plugin` archives.

### For deployers and operators

- [Deploying Loam](deploy.md) — static sites, `loam-host` (TLS, reverse proxy, backups, OCI/Kubernetes secrets, `[mcp]`, `[discovery]`, `[skills]`), and signed desktop installers.
- [The desktop's store file](desktop-store.md) — where `loam.sqlite` lives, startup and on-demand backups, restore, and read-only access.
- [Plugins and desktop](plugins-and-desktop.md) — installing `.loam-plugin` bundles and managing desktop inbound MCP skills.

## Live generated references

Generated directly from workspace schemas and catalogs (verified by `guide-refs.test.ts`):

- [Manifest reference](reference/manifest.md) — `app-manifest.v5.json` keys, `ADMITTED_KEYS`, and `ARTIFACT_MANIFEST_KEYS`.
- [Grants reference](reference/grants.md) — `GRANT_CATALOG_V1`, `SERVED_GRANTS_V2`, and `ARTIFACT_GRANTS`.
- [Surfaces and compositions reference](reference/surfaces.md) — `SURFACE_CATALOG_V1`, `COMPOSITIONS_V1`, `ICONS_V1`, and `SHELL_RESERVED_CHORDS_V1`.
- [Kit elements reference](reference/kit.md) — `KIT_ELEMENT_NAMES_V1`, `WORKER_KIT_ELEMENT_NAMES_V1`, and `RENDERER_ALLOW_LIST`.
