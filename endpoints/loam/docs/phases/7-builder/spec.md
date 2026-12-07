# Phase 7 specification: the builder

Epic: [#4314](https://github.com/lushly-dev/afd/issues/4314). File new work for this area as its sub-issue.

| Field | Value |
| --- | --- |
| Phase | 7, the builder ([architecture section 9](../../architecture.md#9-phases)) |
| Owner | The coordinator approves under the owner's delegation of 2026-11-01, after an independent review, except the [questions for the owner](#questions-for-the-owner), which the owner answers; the phase 7 owning agent implements. **D185 and D189 add a gate:** this specification is not approved before the measurements of [section 0](#0-measurements-before-approval-d189) are recorded, WKWebView's included |
| Read first | [STATUS.md](../../STATUS.md); the [decision log](../../decisions.md) (D47, D48, D49, D54, D59 to D63, D148, D153, D185, D189 above all); [phase 1](../1-app-contract/spec.md)'s [6.1](../1-app-contract/spec.md#61-the-sandbox-proxy), [6.2](../1-app-contract/spec.md#62-the-view-protocol), [6.3](../1-app-contract/spec.md#63-the-handler-frame), [9.7](../1-app-contract/spec.md#97-decided-by-step-5) and [section 12](../1-app-contract/spec.md#12-security); [phase 5](../5-copilot/spec.md)'s [3.2](../5-copilot/spec.md#32-where-the-runtime-runs-and-its-ports-the-trust-boundary), [5.3](../5-copilot/spec.md#53-taint), [section 6](../5-copilot/spec.md#6-autonomy-enforced-and-approval-health-d145) and 9.5; [phase 6](../6-hosts/spec.md)'s P6-D3; the [architecture](../../architecture.md)'s builder row, principle 20 and "Building inside the shell" |
| Elevation | **Two levels, said per section, as phase 5 did.** Milestone A (sections 3 to 9, 11 and 12) is written to phase 6's elevation: exact shapes, names, files, tests and pull requests, so an implementing agent needs no further design decision, and where it finds one it stops and amends this document by pull request. Milestones B and C (sections 10 and 13) decide each shape and each trust rule; their exact command tables, schemas and tests are written by an amendment to this document **before** their first step starts |

## Status

- **State:** written 2026-12-05 by the design session that took [#3323](https://github.com/lushly-dev/afd/issues/3323)'s answer (D189) forward. **Revised the same day** after two independent reviews of `68725e97`, a trust and security review and a general review with a walk of the jobs, each of which said "revise"; every finding is answered in [Review 2026-12-05](#review-2026-12-05). A re-check of `758c540c` found every blocker resolved and one new one, the taint of the builder's own loop; seven re-checks in all narrowed its exemption and closed the paths around it, until 3.7's rules became allow-lists. The pull request's two-model review followed ([its record](#the-pull-requests-review-63437607)). **Approved 2026-12-05** by the coordinator, relaying the owner through Focus, on [#4298](https://github.com/lushly-dev/afd/pull/4298), with Q1 to Q6 answered as recommended; nothing built. D189's three measurements were taken the same day ([section 0](#0-measurements-before-approval-d189)); WKWebView's WebRTC result came from this pull request's run of `loam-desktop.yml` on macOS (47524308322) and is in [0.2](#02-webrtc-by-engine-and-webview), so the measurements D189 requires are complete. Ten decisions, D190 to D199, are decided with the approval ([amendments](#amendments-to-the-architecture-and-the-decision-log)), and the architecture and phase 1's section 12 carry them. The six [questions for the owner](#questions-for-the-owner) are answered as recommended.
- **Last verified:** 2026-12-05 against `main` at `90cf30c7`, from this evidence read in the repository:
  - **The view sandbox:** `endpoints/loam/packages/web/public/sandbox/proxy.js:12` (`INNER_CSP`), `web/public/sandbox/proxy.html` (the proxy's `<meta>` policy), `chrome/src/view/channel.ts` (the outer frame's `allow-scripts allow-same-origin allow-forms`), `chrome/src/view/handler-frame.ts` (D61's handler frame, under the same policies), `chrome/src/view/tokens.ts` and `chrome/src/view/fonts.ts` (tokens and `data:` faces sent in the host context).
  - **The copilot boundary:** `packages/deployment/src/frame-policy.ts` (`COPILOT_FRAME_PATH`, `copilotFramePolicy`), `packages/desktop/src-tauri/src/site.rs:38` (`copilot_policy`), `packages/copilot/src/frame/bootstrap.ts` (one `blob:` worker per session whose only line is `importScripts`), `packages/copilot/test/probes.ts:252` (the worker's `typeof RTCPeerConnection`), `packages/web/test/browser/copilot.test.ts:450` and `packages/desktop/test/copilot.test.ts:249` (S2 as P5-A2).
  - **The tests that pin WebRTC from a view:** `packages/web/test/browser/apps/view.test.ts:623` ("still reaches WebRTC") and `:642` (the `webrtc 'block'` tripwire); `packages/desktop/test/view.test.ts:125` (P6-D3, recorded, not asserted).
  - **The kit:** `packages/sdk/src/index.ts:801` (`KIT_ELEMENT_NAMES_V1`, 14 names, 11 of them Violet), `packages/chrome/src/apps/kit-loader.ts` (`kit.define`, native apps only), `foundations/fast-af/packages/violet-elements/custom-elements.json` (81 `violet-*` tags), `packages/chrome/specimens/custom-elements.json` (7 `loam-*` tags). No view bundles a kit element: `apps/checklist/src/editor-styles.ts` draws what three of them look like.
  - **What phase 1 left for phase 7:** `packages/cli/src/check.ts:215` (`checkApp(files, options)`, no Node built-in, "so phase 7's shell command can reuse it"), `:120-131` (`AppCheckReport`: `ok`, `refusals`, `warnings`, `exposure`, `kind`, `manifest`, `trust`); `packages/cli/src/file-rules.ts:246-250` (a view names `[view] handlers` and each `ui.resources[].path`, built single-file HTML); `packages/manifest/schemas/app-manifest.v4.json` (`view.handlers` must end in `.html`); `packages/manifest/src/read-pack.ts:49` (`INSTANCE_ID_PATTERN = /^[a-z][a-z0-9]{0,31}$/`) and `:58` (`FORBIDDEN_SPECIALIST_DOMAINS`, which holds the shell's domains, `app` among them); `packages/manifest/src/catalogs.ts:132` (`ui.automations`, `servedFrom: 7`) and `:158-170` (`GRANT_CATALOG_V1`); `packages/manifest/src/refusal-map.ts:117`; `packages/testing/src/index.ts:4` ("Affordance grading is phase 7 (D49)").
  - **The kernel:** `kernel/src/kernel.ts:91-93` (`KernelInterface = 'palette' | 'agent' | 'apps' | 'mcp'`, one registry each) and `:1050-1055` (a call runs on `registries[iface]`); `kernel/src/late/index.ts:186` (`humanOnly`: an agent may not call a command in `HUMAN_COMMANDS` or `OWNER_COMMANDS`, checked by name); `kernel/src/copilot/types.ts:299` (a turn's default budget, 40 calls); `kernel/src/documents/document-types.ts` (the document type registry).
  - **Nothing of the builder exists:** no `app-create`, `app-draft-write`, `app-preview`, `app-publish`, `app-version-list`, `app-export`, `app-usage-get` or `app-install` in any package; `kernel/src/shell-command-names.ts` lists the shell commands that do.
- **Done:** D189's measurements ([section 0](#0-measurements-before-approval-d189)), with their scripts and raw results in [measurements/](measurements/); the macOS barrier test now records the WebRTC probe in each of its three frames, with a 5 s limit, and asserts the copilot's worker has no `RTCPeerConnection`.
- **Amended 2026-12-05:** [D201 to D222](#amendments-d201-to-d222-decided-2026-12-05), decided by the owner with [Q7 to Q9](#q7-approval-must-another-owner-approve-where-one-exists). Step 1 builds to D212 and D222.
- **Built:**
  - **Step 1, the jobs**, merged in [#4392](https://github.com/lushly-dev/afd/pull/4392): the seeds' content in `kernel/scenarios/p7-drafts.ts` (`p7-base`'s Groceries, with D212's full version 5 manifest, and its overlays `p7-team`, `p7-team-approved`, `p7-team-installed`, `p7-doctype`, `p7-events` and `p7-affordance`), the scripts `build-pantry` and `grade-groceries`, and the runner holding each of the 13 files to the step that builds its commands (`kernel/src/scenarios.test.ts`); D214 and D222 applied to the files. Each seed is registered in `seeds.ts` by the step that builds what it needs: `p7-base` by step 4's artifact store.
  - **Step 2, the renderer** ([#4411](https://github.com/lushly-dev/afd/issues/4411)): `packages/renderer` with the protocol, the allow-list generated from Violet's manifest with D202's closed types (`src/allow.generated.json`, `RENDERER_ALLOW_LIST`, to which P7-A2 holds step 4's `app-kit-list` equal in `kernel/src/builder/kit-list.test.ts`), the renderer with D203's ordered batches and chunked resync, the classic `bootstrap.js` and `kit.js`; `rendererFramePolicy` on the hosted and static lanes and `renderer_policy` in `site.rs`; `budget`'s two rows, the bootstrap's ceiling amended to 17,000 ([14.4](#144-amended-2026-12-05-the-renderer-bootstraps-ceiling)). P7-A2 passes in Chromium, Firefox and WebKit; P7-A3 in the three engines over HTTPS and in Rust's `site.rs` tests; its WebView2, WebKitGTK and WKWebView suites (`desktop/test/renderer.test.ts` and the macOS barrier) run only in `loam-desktop.yml`, not on a developer's machine. The handler worker of 3.4 is step 3's. Its open points are [follow-ups](#follow-ups).
  - **Step 3, the remote SDK entry and manifest version 5** ([#4441](https://github.com/lushly-dev/afd/issues/4441)): `@lushly-dev/loam-sdk/remote` (`src/remote-runtime.ts`), whose view runtime sends 4.1's batches from `seq` 1 with no gap, paced to 4.5 and answered by a chunked resync from its mirror, and whose handler worker keeps phase 1's 6.3 protocol with D205's results (`src/handler-call.ts`, shared with `/view`); `WORKER_KIT_ELEMENT_NAMES_V1`; the renderer refusing a `seq` gap (the owner's decision of 2026-12-06) and the handler frame `handlers.html` (3.4); `app-manifest.v5.json` with `[view] runtime = "worker"` and `.js` entries, refused under versions 1 to 4; `checkApp` and `loam app pack` reading a worker app with the worker trust line (D212), which the single-file rule does not read; the kernel refusing a worker app with `APP_WORKER_UNAVAILABLE` until step 6. `TRUST_LINES_V1` moved to its own module (`manifest/src/trust-lines.ts`), still exported from the root, so the worker line loads with `apps` and the kernel's `late` chunk measures 199,371 of 199,800 with no ceiling raised. P7-A3's units (`sdk/src/remote.test.ts`, `renderer/test/bundle.test.ts`, the gap in `renderer/test/browser/renderer.test.ts`) and P7-A8's pack half (`cli/src/worker-app.test.ts`, `manifest/src/version-five.test.ts`).
  - **Step 4, artifacts** ([#4412](https://github.com/lushly-dev/afd/issues/4412)), merged in [#4425](https://github.com/lushly-dev/afd/pull/4425): `kernel/src/builder/` (`app_artifact`, `app_artifact_version`, `app_artifact_store` tables; `AppArtifactV1` / `AppVersionV1` records; 5.3 + D215 limits with `APP_INPUT_TOO_LARGE` and `app-draft-read` SHA-256 journal redaction; D219 optional `artifact` input shapes; D220 `purgePersonStore`; D221 `isWorkerAppManifest`; 3.7 `artifact:<id>` taint; the seven commands `app-create`, `app-artifact-list`, `app-artifact-get`, `app-draft-read`, `app-draft-write`, `app-artifact-delete`, `app-kit-list` with `kitAllowList` injection seam; `p7-base` artifact seed in `seeds.ts`; P7-A1 tests).
  - **Step 5, `app-check` in the shell** ([#4458](https://github.com/lushly-dev/afd/issues/4458)): `kernel/src/builder/check.ts` (section 9's rules, `ARTIFACT_MANIFEST_KEYS`, `checkArtifact`) and `link.ts` (D204's Acorn linker), loaded only by `app-check` in a chunk of their own (156,255 bytes minified, Acorn and the remote entry's text in it); the command `app-check`, which stores the report and, on a pass, the bundles with the revision, and which a write resets to `editing`; the check injected by the host (D213) as `AppCheckPortV1` (`checkApp`, `parseManifestToml` and the surface rules), which `web/src/app-check.ts` is and the browser and desktop shells load on the command's first run, with `APP_CHECK_UNAVAILABLE` when a host gives none; the remote entry's text from `@lushly-dev/loam-sdk/remote-bundle`, a classic IIFE the SDK's build writes with its version (`REMOTE_ENTRY_VERSION`, the package's version and the text's digest); `validateCommandSurface` in `@lushly-dev/afd-testing/browser`. P7-A5's units in `kernel/src/builder/check.test.ts`, with Groceries' handlers bundle answering a call through a handler worker's protocol, and a 2 MiB draft checked in about 1 s on a developer's machine. First paint and the `late-settings` chunk measure 366,475 of 366,500 and 149,989 of 150,000, with no ceiling raised. No scenario file is held to step 5. Its open points are [follow-ups](#follow-ups).
  - **Step 6, worker apps and preview** ([#4502](https://github.com/lushly-dev/afd/issues/4502)), merged in [#4537](https://github.com/lushly-dev/afd/pull/4537): the kernel loads a worker app (`apps/worker.ts`; step 3's `APP_WORKER_UNAVAILABLE` refusal is gone, and D221's `APP_RUNTIME_REFUSED` refuses `runtime = "worker"` on any kind but `view`), its handlers in a handler worker through the host's `openHandlerWorker` port, served by their names without the domain (4.7), and its view's calls routed by the owner's rule of 2026-12-06: a name the manifest declares is the app's own, and any other is a shell command under its grants; the broker's log limits (3.3); the app record's `source` (`deployment`, `host` or `artifact`). `app-preview` and `app-draft-log-list` (`builder/preview-commands.ts`, with the preview's runtime in `builder/preview.ts`, loaded on the first preview; `scripts/check-kernel-domains.mjs` now lets `builder` import `apps`, whose frame host and routing a preview runs on): a separate registry `CallOptions.copy: 'preview'` reaches, the store namespace (artifact, person, preview), 3.7's unconfirmed allow-list (`APP_PREVIEW_UNCONFIRMED`) and D214's refusals (`APP_PREVIEW_GRANT_REFUSED`), the baseline per artifact and person (`app_artifact_baseline`) that an agent's `app-preview` asks against, with its grants and commands on the confirmation, taint by `artifact:<id>`, and a write, a delete or a change of person ending the preview. The SDK's worker store writes with `put` alone. `loam deployment check`, the hosted relay and the desktop's packed-manifest check read version 5 worker apps, and a shell's `frame-src` names the sandbox origin whenever the deployment sets one. The runner's `[copy: preview]`; `draft-cannot-leave`, `draft-checked-before-run` and `draft-on-console` run on `p7-base`, which now runs the CLI's check and a Node handler worker. P7-A4's kernel half (`kernel/src/builder/preview.test.ts`) and browser half (`web/test/browser/apps/worker-app.test.ts`). `budget`'s new `workerMinified` row and six raised ceilings ([14.5](#145-amended-2026-12-06-step-6s-ceilings)), and five more for the review's fixes ([14.6](#146-amended-2026-12-06-step-6s-review-fixes)).
  - **Step 7, the builder section** ([#4563](https://github.com/lushly-dev/afd/issues/4563)), merged in [#4582](https://github.com/lushly-dev/afd/pull/4582): `section-open` takes `builder`, its `path` the artifact, and the chrome's `builder` chunk (`chrome/src/builder/`) shows it in main, loaded as the other sections are. New's last entry, App, opens it with focus on a new app's title; Create runs `app-create` and opens the stage on the artifact. The list of the person's artifacts sits in the section beside the stage, not in the sidebar ([follow-ups](#follow-ups)). The stage shows the draft's revision, its state and publication; Check runs `app-check`, and the check's summary and each refusal and warning, with its code, message, suggestion and file or key, stand above the stage; "Run with my confirmation" is the person's own `app-preview`, a trusted click on a revision whose check passed, held back with the check's summary otherwise. Its tabs are Console (phase 1's console over the preview's commands, called with `copy: 'preview'`), View when the checked manifest has a worker view (the view frame on the preview's broker, which the kernel now exposes as `previewView`) and Files, read only. A write ends the preview and the stage says the draft's new revision; leaving the builder ends it through the kernel's new `previewEnd`. The browser test (`web/test/browser/apps/builder.test.ts`) drives New, Create, Check, Run, a console command, the starter's view in a real renderer frame and the files, with axe; Specimen captures the section empty, its stage with findings and its files, with axe, in three themes and both densities. `budget`'s new `builderMinified` row and two raised ceilings ([14.7](#147-amended-2026-12-07-step-7s-ceilings)).
  - **Step 8, versions, publish to self and usage** ([#4564](https://github.com/lushly-dev/afd/issues/4564)), merged in [#4585](https://github.com/lushly-dev/afd/pull/4585): `builder/versions.ts`, in the builder's chunk, with `app-publish`, `app-version-list`, `app-version-restore` and `app-usage-get`. A version keeps its files, bundles, manifest and the remote entry's `REMOTE_ENTRY_VERSION`, which `app-check` stores with a pass and the digest covers (5.1, 5.3); a read shows it without files and bundles (section 6, amended). `app-publish` installs the version for its owner (section 10, as built): an `app_artifact_install` row per workspace, artifact and person, the installed copy loaded by the apps runtime as a worker app of source `artifact`, at once and at each boot, with the store namespace (artifact, person, installed), commands described by the shell (3.7) and its answers tainted by `artifact:<id>`; the installed copy of the same artifact no longer blocks its preview, so the two run at once. Its confirmation shows the grants with their reasons and the commands. Deleting the artifact uninstalls it and `purgePersonStore` removes a person's installs. `app-usage-get` reads the journal's new `surface` field (`console` from `CallOptions.surface` on `call`, `view` from a view frame's calls), the caller's own top-level calls in the same scope (D218). `p7-base` writes `P7_AUTONOMY`'s row, and `publish-to-self` and `usage-by-surface` run. P7-A7 (`kernel/src/builder/versions.test.ts`, with P7-A4's installed copy beside a preview) and P7-A9 (`kernel/src/builder/usage.test.ts`). Three ceilings raised ([14.7](#148-amended-2026-12-07-step-8s-ceilings)).
  - **Step 10, export and import** ([#4583](https://github.com/lushly-dev/afd/issues/4583)), merged in [#4591](https://github.com/lushly-dev/afd/pull/4591): `kernel/src/builder/export.ts`, in the builder's chunk: `app-export` of a version or the draft as a package with `package.json` and a `vite.config.js` that builds each entry present as a classic IIFE bundle in one `vite build`; `app-import`, renamed when its id is taken, and D215's `app-import-chunk` and `app-import-finish` with the `app_artifact_import` table; the codes `APP_IMPORT_INVALID`, `APP_IMPORT_NOT_FOUND` and `APP_IMPORT_OUT_OF_ORDER` ([11.2's record](#as-built-by-step-10)). P7-A8's kernel half (`kernel/src/builder/export.test.ts`) and its round trip through `vite build`, `loam app check` and `loam app pack`, with D204's comparison of the shell's bundles and Vite's (`kernel/src/builder/export-roundtrip.test.ts`). `export-and-import` runs; its export step checks the package's name and not its files' text, as the runner cannot name a file ([follow-ups](#follow-ups)). No ceiling raised: on `main` after steps 7 and 8, the kernel's `late` chunk measures 200,285 of 200,330 and the kernel alone 178,712 of 178,755.
- **Not done:** step 9 and steps 11 to 18 of the [implementation plan](#20-implementation-plan).
- **Follow-ups:** [below](#follow-ups).

## What this phase serves

The architecture's phase 7: "App from New, the console as the first stage, the builder agent with the SDK and design skills, `app-check` in the shell, sandboxed preview, the publish lifecycle with versions, changelogs and owner approval, the usage view (`app-usage-get`), export to a package, the document type kit, app-declared triggers and actions, affordance tests." Its exit criterion: "A person with no repository describes an app to the copilot; the agent builds a draft that passes `app-check` and runs sandboxed on the console; an owner approves it for the team and a second person installs it; `app-export` yields a package the repository workflow accepts; an affordance test grades the app's commands." What it must settle: "The artifact record and states; the sandbox policy and kit delivery into it; the builder agent's tools and skills; the publish approval policy; promotion rules to native; the document type kit's editors; the triggers and actions contract; the affordance test harness."

Principle 20 binds every section: "A draft app is a workspace artifact; the console is its first stage; the builder agent works only through `app-*` commands and the store, never a terminal; drafts run sandboxed; publication is a versioned lifecycle with an owner's approval for the team; a repository is optional."

**D189 is this phase's starting point.** "A view whose author is not the deployer runs its code in a worker, not in the view's frame … A first-party frame renders that view's interface from the worker's messages, from an allow-list of kit components and attributes (remote DOM); the author's code gets no DOM of its own." Its cost is this phase's: "a remote-DOM renderer, and an outside view limited to the kit, with no raw DOM or canvas."

### Carried from earlier phases, answered here

| From | What it asks | Answered in |
| --- | --- | --- |
| D189, D185 | Re-measure WebRTC from a view and from the copilot frame in each engine and webview, and the renderer's size and kit coverage, before approval | [Section 0](#0-measurements-before-approval-d189) |
| [#887](https://github.com/lushly-dev/afd/issues/887) | The sandbox policy for drafts, kit delivery into the sandbox, and the content security policy | [Sections 3 and 4](#3-who-wrote-a-view-and-where-its-code-runs-d190-to-d192) |
| [#888](https://github.com/lushly-dev/afd/issues/888) | The builder agent's skills, the SDK skill and the design skill, in `skills/exports.json` | [Section 8](#8-the-builder-agent-d195) |
| D47 | "A repository app can be edited in the builder through the same commands" | [11.2](#112-import) (`app-import`) for worker apps; frame and native apps stay in the repository (section 18) |
| Phase 1, section 13 | "A shell-side `app-check`, drafts, the sandbox policy, kit delivery into a sandbox, promotion, export", seams `checkApp(files)`, `styles.variables`, "the frame's CSP in one place" | Sections [3](#3-who-wrote-a-view-and-where-its-code-runs-d190-to-d192), [9](#9-app-check-in-the-shell) and [11](#11-export-import-and-promotion-d197) |
| Phase 1, 12 and D61 | Whether an outside author's handler frame moves to a worker too; neither D189 nor section 12 says | [3.4](#34-an-outside-apps-handlers-d192): yes (D192) |
| Phase 1, 7.7 and phase 5 | `app-usage-get` and the console's usage view | [Section 12](#12-the-usage-view) |
| Phase 1, `ui.automations` (`servedFrom: 7`) and D171 | Automations, and per-app durable event cursors (`event-ack`) | [13.2](#132-triggers-and-actions) |
| Phase 1, testing | Affordance grading (D49) | [13.3](#133-affordance-tests) |
| Phase 2 documents | D49's "document type kit", the type kit's later place | [13.1](#131-the-document-type-kit) |
| D49 | Packages "validated by `app-check` on install" | [Section 10](#10-the-publish-lifecycle-d196-milestone-b-decided-here-exact-by-amendment) |
| [#710](https://github.com/lushly-dev/afd/issues/710) | Size, rate and storage limits for what a frame sends | [4.5](#45-limits) for the renderer; the journal budget stays #710's |
| STATUS, 2026-11-10 | "Confirm in the phase 6 and 7 specifications that a deployment's app list covers apps kept outside `apps/`" | [3.1](#31-the-rule-d190): artifacts are not deployment apps; a deployment's list is unchanged |

## Trajectory refresh

Checked 2026-12-05 for this phase only.

- **MCP Apps 2026-01-26** (W1) still defines a view as HTML in an iframe. Nothing in it renders a view from a worker, so a worker view is a Loam host behaviour: an exported worker app (section 11) is a Loam package, and its view is not an MCP Apps `ui://` resource.
- **Remote DOM.** `@remote-dom/core` 1.12.1 (published 2026-10-30, Shopify; MCP-UI renders with it) separates a sender, which needs a DOM polyfill in the worker, from a `DOMRemoteReceiver`. [0.4](#04-the-renderers-size) measures both and chooses a smaller protocol of Loam's own (D191).
- **`webrtc 'block'`** is still unhonoured: Chromium 159 and Firefox 159 gather ICE with or without it (E2's tripwire on `main`, 2026-12-05), and WebKit's [255651](https://bugs.webkit.org/show_bug.cgi?id=255651) and Mozilla's [1783489](https://bugzilla.mozilla.org/show_bug.cgi?id=1783489) are open.
- **Transferable `RTCDataChannel`.** Chromium 159, Firefox 159 and WebKit 27.2 all expose `RTCDataChannel` in a dedicated worker, though none exposes `RTCPeerConnection` there ([0.3](#03-what-else-leaves-a-worker)). A worker holds a data channel only if a window transfers one to it, so 3.5 forbids the frame and the host ever doing so.

## Terms

| Term | Meaning |
| --- | --- |
| **App artifact** | A draft or published app stored in the workspace store with its manifest, files, check result, versions and approvals (the architecture's glossary) |
| **Draft** | An artifact's working copy: files that change, a revision number, the latest check |
| **Version** | An immutable, numbered snapshot of a draft, with a changelog and a content digest |
| **Worker app** | An app whose code runs only in dedicated workers: its view through the renderer (a **worker view**), its handlers in a handler worker. Every artifact is one (D190); a deployment app may be one by its manifest |
| **Outside author** | Anyone whose code reaches a person through the workspace store: a builder's draft, and any published artifact. D190 makes this a mechanical rule |
| **Deployer-chosen app** | An app in the deployment's app list, or installed on the desktop by its owner through the trusted host (D63, D148) |
| **Renderer frame** | The first-party, opaque-origin frame on the sandbox origin that starts a worker app's view worker, applies its tree operations and sends back events (3.2) |
| **Handler worker** | A worker that runs a worker app's command handlers, in a hidden renderer frame with no tree (3.4) |
| **Builder** | The shell section where an app is created, built by the copilot, checked, previewed, published and exported |
| **Builder agent** | The copilot in its `builder` profile: the copilot's own session with the builder's skills and tools added, never a terminal (D195) |

## Jobs and scenarios

The jobs come before the commands (AFD's rule), one file per job in [`scenarios/`](scenarios/), in phase 5's format: milestone A's seven at the top, milestone B's three in `milestone-b/` and C's three in `milestone-c/`, whose shapes are drafts their amendments make exact. Until the commands exist they are checked, not run; each becomes a test in the step that builds it, and **P7-A6 starts from "every scenario tagged `slice` passes"**.

- **Seeds.** `p7-base` is `p5-base` with one checked headless draft, Groceries (`art_groceriesaaaaaaaaaaa`, instance `groceries`, revision 3, a `store` grant, `groceries-item-add` and `groceries-item-list`), owned by Ada, and the test provider's script `build-pantry`, and an autonomy row setting `groceries-item-add` to `act` for agents, as `p5-base` does `tally-add` (`kernel/scenarios/p7-drafts.ts`, `model-scripts.ts`). `p7-team` is the hosted lane with Ada, an owner, and Bea, a member, who owns Groceries with version 1 published to herself. Later files name overlays (D222): `p7-team-approved`, `p7-team` with version 1 approved for the team, and `p7-team-installed`, that version also installed by Ada; `p7-doctype`, Groceries at revision 4 declaring `groceries-list`, and `p7-events`, Groceries at revision 4 declaring `groceries.item-added`, which `groceries-item-add` publishes under an `events` grant, each published to Ada; and `p7-affordance`, Groceries with four prompts in `tests/affordance.json` and the script `grade-groceries`. A file's `seed:` tag selects its seed; `p7-base` is the default.
- **Two new step directives**, beside phase 4's: `[copy: preview]` calls a command on the person's preview copy, as the stage's console does (7.2; step 6), and `[person: <name>]` runs a step as that person (step 11).
- **Checked on 2026-12-05** with `afd scenario validate`, dry-run `validateScenario` and `scenarioCoverage`: 13 files, 75 steps, 0 errors; **again in step 1**, after D214 and D222, 13 files, 78 steps, 0 errors, against the same 25 commands (D215's `app-import-chunk` and `app-import-finish` came after; no job calls them, so their units in step 10 test them); **all 25 drafted commands** (section 6's 16, section 10's 6, and C's drafts `automation-create`, `automation-list` and `event-ack`) are used by a job. The shell commands they also call exist already (`editor-get`, `copilot-session-start`, `copilot-message-send`, `notification-list`, `notification-act`, `run-list`, `document-type-list`, `document-create`, `document-open`), `groceries-*` are the seeded draft's, and `notessync-note-count` is the draft `draft-cannot-leave` writes. Writing them changed the draft: `app-preview` and `app-publish` take the `revision` the caller saw, `app-import` renames on a collision, and `app-artifact-delete` is refused while a team version is live.
- **Refusals no job shows,** each a unit test instead: `APP_ARTIFACT_LIMIT`, `APP_NOT_OWNER`, `APP_INSTANCE_CONFLICT`, `APP_RUNTIME_REFUSED` and `APP_PREVIEW_UNCONFIRMED` (P7-A1, P7-A4, P7-A5), `APP_INSTALL_CHECK_FAILED` and `APP_TEAM_UNAVAILABLE` (milestone B's units), and `APP_WORKER_UNAVAILABLE`, which needs an engine that cannot start a worker.
- **Walked** by the general review of 2026-12-05, which walked each job's path through the commands; its findings are in [Review 2026-12-05](#review-2026-12-05). Every model in them is scripted, so a file shows what Loam does with a model's choices, never whether a model chooses well; that is affordance grading's (13.3). The owner cuts, adds and ranks the jobs with [Q5](#q5-scope-do-the-document-type-kit-and-automations-gate-the-exit).

| # | Job | Milestone | Scenario |
| --- | --- | --- | --- |
| 1 | When I have an idea for a small app, I want to describe it to the copilot and get a working draft without a repository, so that building one is a conversation | A | `describe-an-app` |
| 2 | When the builder writes a draft, I want it checked before it runs, with findings the agent can act on, so that a broken draft never reaches my screen | A | `draft-checked-before-run` |
| 3 | When a draft runs, I want it unable to send my data anywhere, and to see what it may read before the agent runs it, so that trying an app the agent wrote is safe | A | `draft-cannot-leave` |
| 4 | When a draft has commands and no UI yet, I want to run them on the console, so that "no UI yet" is a usable state (D48) | A | `draft-on-console` |
| 5 | When I like a draft, I want to publish it to myself as a version with a changelog, and go back to an earlier one, so that changes are deliberate | A | `publish-to-self` |
| 6 | When an app outgrows the shell, I want a package the repository workflow accepts, and to bring it back to the builder, so that leaving and returning are cheap | A | `export-and-import` |
| 7 | When I want to know whether an app is used, I want my calls per command per surface, so that I can tell which commands matter | A | `usage-by-surface` |
| 8 | When I publish an app to my team, I want an owner to approve that version first, so that nobody's code reaches colleagues unreviewed | B | `team-publish-approved` |
| 9 | When a colleague's app is approved, I want to install it and run it, sandboxed, with my own data kept to me, so that the team shares tools | B | `install-a-team-app` |
| 10 | When a published version is wrong, I want an owner to revoke it everywhere at once, so that a mistake stops spreading | B | `revoke-a-version` |
| 11 | When my app keeps a kind of document, I want to declare a text or table editor instead of writing one, so that a document of that kind needs no editor code (D49, D216) | C | `declared-document-type` |
| 12 | When something happens in one app, I want an automation to call another app's command, so that apps compose without code (D49) | C | `automation-runs` |
| 13 | When I write an app's commands, I want a test that grades whether a model picks them from what it is shown of them, so that agents can use my app (D49) | C | `affordance-graded` |

## 0. Measurements before approval (D189)

### 0.1 Method

Taken 2026-12-05. The scripts and raw results are in [measurements/](measurements/), with how to rerun them in each script's header.

- **M1, WebRTC.** `m1-webrtc-probe.mjs` serves a shell origin (`127.0.0.1`) and a second sandbox origin (`localhost`) from two local HTTP servers, and builds in one page the three production shapes with their exact policies:
  - (A) a view's opaque inner frame under the proxy's `<meta>` policy and `INNER_CSP`;
  - (B) the copilot frame (`sandbox="allow-scripts"`, `copilotFramePolicy`'s header) with a worker started as `bootstrap.ts` starts one, from a `blob:` whose only line is `importScripts`;
  - (C) a draft's worker in a frame under 3.2's policy as first drafted, which still had `style-src 'unsafe-inline'` (M3 then showed it unneeded; no network result depends on it), its code sent as text and run as the `blob:` worker's own script.

  In each frame it runs E2's ICE probe against a UDP listener on 127.0.0.1 that the test owns, and counts the STUN packets that reach it: a packet there reached a host the frame's code chose. WebRTC is not governed by CSP, so running that probe through Playwright's `evaluate` does not weaken it. In each worker the probes run as the worker's own script, under its policy, and record what of WebRTC exists and try every other exit of [0.3](#03-what-else-leaves-a-worker). Firefox was launched with `media.peerconnection.ice.loopback` on, so its ICE could reach a loopback listener. The machine has non-loopback interfaces, so ICE gathers as on a person's machine. The harness is plain HTTP on loopback hosts, which browsers treat as secure contexts; P7-A3 repeats the worker probes over HTTPS with a listener per exit.
- **WebView2 and WebKitGTK** are read from the latest `loam-desktop.yml` runs that tested them (phase 6's P6-D3 for a view, phase 5's P5-A2 S2 for the copilot frame and its worker), `results/m1-webrtc-ci.json`. **WKWebView** had no probe: this pull request adds it to `desktop/test/macos/barrier.test.ts`, which builds the proxy, view and copilot shapes on `loam-sandbox://localhost`. WKWebView is the WebKit framework Safari runs on, so its row is also the Safari engine's copilot frame and worker.
- **M2, the renderer's size.** A prototype renderer, `measurements/renderer/`, applies tree operations for an allow-list of the 11 Violet elements in `KIT_ELEMENT_NAMES_V1` (attributes and events generated from the custom-elements manifest) and plain text tags. It is built with Vite 8.3.5 at `main` `90cf30c7`, and compared with `@remote-dom/core` 1.12.1 built by esbuild 0.28.2. Sizes are minified and `gzip -9` bytes.
- **M3, kit coverage.** Two measures. `m3-kit-e2e.mjs` runs the prototype in each engine under 3.2's policy: a draft's worker builds a form of all 11 Violet kit elements, Playwright types, clicks and chooses in it, and the worker records what the events told it; the same draft also tries `script`, `iframe`, `img`, `a`, `onclick` and `style`. `m3-kit-coverage.py` classifies all 88 tags of the two custom-elements manifests by what crossing a message boundary would need.

### 0.2 WebRTC by engine and webview

"Packets" is the number of STUN requests that reached the test's own listener at an address the frame's code named. Where only `offer` is shown, the probe created an offer and did not count packets.

| Engine | Where measured | A view's frame (phase 1's policies) | The copilot frame | A worker (copilot shape) | A worker (a draft's shape, 3.2) |
| --- | --- | --- | --- | --- | --- |
| Chromium 159.0.8154.6 | Local, Linux | `offer`; 5 packets | `offer`; 5 packets | No `RTCPeerConnection` | No `RTCPeerConnection` |
| Firefox 159.0 | Local, Linux | `offer`; 6 packets | `offer`; 6 packets | No `RTCPeerConnection` | No `RTCPeerConnection` |
| WebKit 27.2 (Playwright 2388) | Local, Linux | `offer`; 5 packets | `offer`; 5 packets | No `RTCPeerConnection` | No `RTCPeerConnection` |
| WebView2 157.0.4341.60 | `loam-desktop.yml`, Windows, scheduled run 47363554773 (2026-12-04) | `offer` (P6-D3) | `RTCPeerConnection` is a function (P5-A2) | No `RTCPeerConnection` (P5-A2) | The copilot worker's environment; P7-A3 adds the draft shape |
| WebKitGTK 2.52.6 | `loam-desktop.yml`, Linux, merge-group run 47503745876 (2026-12-05) | No `RTCPeerConnection`: `ReferenceError` (P6-D3) | No `RTCPeerConnection` (P5-A2) | No `RTCPeerConnection` (P5-A2) | As the copilot worker; P7-A3 adds the draft shape |
| WKWebView, WebKit.framework 21624.5.1.11.3 on macOS 26.7.2 (Apple WebKit, Safari's engine) | `loam-desktop.yml`, macOS, run 47524308322 (2026-12-05), the barrier test's `M1 WebRTC on WKWebView` line | `offer` (the proxy and the opaque view frame) | `offer` | No `RTCPeerConnection` (asserted); `RTCDataChannel` exposed | As the copilot worker; P7-A3 adds the draft shape |
| Apple WebKit, Safari's build | `loam.yml`'s `WebKit suites` on macOS, run 47508427724 (2026-12-05) | E2's "still reaches WebRTC" passes: `offer` | Not run there; WKWebView's row stands for it | Not run there | Not run there; P7-A3 adds it |

**What it shows.** In the three engines where packets were counted, both a view's frame and the copilot frame sent packets to a host of the code's choosing under today's policies, with no CSP report. Elsewhere the evidence differs by shape: a view's frame created an offer in WebView2 and in Apple WebKit (the first step of the same path); WebView2's copilot frame was shown only to have `RTCPeerConnection`; WKWebView's copilot frame created an offer; and the draft's worker shape on the desktop webviews waits for P7-A3. No engine or webview measured exposes `RTCPeerConnection` to a dedicated worker, in each shape it was measured in. The copilot is safe only because its third-party code is confined to the worker (phase 5's T8); its frame's bootstrap is first-party. D189's design holds in every engine measured.

### 0.3 What else leaves a worker

The draft's worker, the three local engines. The listener saw no request from any exit.

| Exit | Chromium 159 | Firefox 159 | WebKit 27.2 |
| --- | --- | --- | --- |
| `fetch` to another origin | Refused (`TypeError`) | Refused (`TypeError`; a `connect-src` report) | Refused (`TypeError`) |
| `WebSocket` | Refused (error event) | Refused (`NS_ERROR_CONTENT_BLOCKED`; a `connect-src` report) | Refused (`SecurityError`) |
| `EventSource` | Refused (error event) | Refused (a `connect-src` report) | Refused (`SecurityError`) |
| `WebTransport` | Not exposed on this harness | Exposed; refused, with a `connect-src` report naming its URL | Not exposed |
| `importScripts` from another origin | Refused (`NetworkError`) | Refused (`NetworkError`; a `script-src` report) | Refused (`NetworkError`) |
| `eval`, `new Function` | Refused (`EvalError`) | Refused (`EvalError`; a `script-src` report) | Refused (`EvalError`) |
| A nested worker from `blob:` | Starts; no `RTCPeerConnection` | Starts; no `RTCPeerConnection` | Starts; no `RTCPeerConnection` |
| A nested worker from `data:` | Refused | Refused (a `worker-src` report) | Refused |
| `RTCDataChannel` | Exposed (a transfer target only) | Exposed | Exposed |
| `RTCRtpScriptTransformer` | Exposed | Exposed | Not exposed |
| `SharedWorker`, `navigator.sendBeacon` | Not exposed | Not exposed | Not exposed |
| An `<img>` to another origin, from the renderer frame | Refused by `img-src data:` | Refused (an `img-src` report) | Refused |

The reports in the Firefox column are its console lines, each naming the directive and the URL. A nested worker was checked for `RTCPeerConnection` only; P7-A3 checks that it inherits the whole policy.

**Two findings for the design.** `RTCDataChannel` and `RTCRtpScriptTransformer` reach a worker only through a window that creates a peer connection and transfers or attaches them, so the renderer frame and the host must never do that (3.5, tested by P7-A3). Second, a module script in an opaque-origin frame is fetched in CORS mode: Chromium refused `frame.js` until the sandbox origin answered `Access-Control-Allow-Origin`, so the renderer's own code is a classic script, as the copilot's bootstrap is (3.2).

### 0.4 The renderer's size

| Piece | Minified | Gzip |
| --- | --- | --- |
| Renderer core: the protocol, the allow-list of 11 Violet elements and plain tags, the bootstrap | 4,036 | 1,734 |
| The kit those 11 elements need, with FAST | 146,004 | 33,310 |
| The author's side, bundled into each draft (`shim.ts`) | 1,028 | 578 |
| `@remote-dom/core` 1.12.1, `DOMRemoteReceiver` | 5,872 | 2,402 |
| `@remote-dom/core` 1.12.1, `RemoteMutationObserver` | 2,440 | 1,129 |
| `@remote-dom/core` 1.12.1, the worker's DOM polyfill with remote elements | 47,077 | 15,759 |

**The kit dominates; the protocol is small.** The renderer frame's page is about 150 KB minified, 35 KB gzip, almost all of it the 11 elements, which the shell's own first paint does not carry: the renderer loads from the sandbox origin when a worker view first opens, so no first-paint row moves (14.1). `@remote-dom/core` would add a dependency and, for a sender that looks like the DOM, 15.8 KB gzip of polyfill to every draft, and it has no allow-list; Loam would write one either way. D191 chooses Loam's own protocol. Section 4's additions to the prototype (the property operation, scoped ids, the focus rule) are small and are measured against 14.2's ceilings by step 2.

### 0.5 Kit coverage

- **The kit apps may use today, end to end.** All 11 Violet elements of `KIT_ELEMENT_NAMES_V1` (badge, button, checkbox, divider, empty-state, icon, option, select, switch, text-area, text-field) were defined, rendered with their shadow roots, and driven from the worker in Chromium 159, Firefox 159 and WebKit 27.2: the worker received the typed text of the text field and text area, the checked state of the checkbox and switch, the chosen option of the select, the button's click, and a `reportValidity()` answer through the method bridge; the icon took its `icon` attribute. **11 of 11.** The renderer refused all six forbidden things (`script`, `iframe`, `img`, `a`, `onclick`, `style`) in every engine and reported each refusal to the worker, with no CSP report.
- **Without `style-src` at all.** That run used 3.2's policy, which has no `style-src`: FAST elements style themselves through constructable stylesheets, which no CSP governs, and the elements drew styled in all three engines. So the frame grants no inline style.
- **The three Loam kit names are not covered.** `loam-list` and `loam-embed` are not in any custom-elements manifest, and `loam-embed` hosts a document editor; `loam-status-item` belongs to status surfaces, not views. 4.2 leaves all three out of worker views in phase 7.
- **The whole library, by what crossing a boundary needs** (`results/m3-kit-coverage.json`, 88 tags: 81 Violet and 7 Loam).
  - 25 need only attributes, slots and events.
  - 13 more expose public fields beyond their attributes: derived state (`hasLabel`, `imageFailed`) or arrays of their own child elements, none an input an author must set.
  - 46 expose public methods. Most are form validation (`checkValidity`, `reportValidity`) or open and close (`show`, `hide`, `toggle`), which 4.4's bridge covers; the rest are internal helpers. The data grid's editors are in this group, but their options and cells are objects the grid reads by reference.
  - 4 expose a field no message can carry as it is: `violet-calendar`'s `disabledDates` (a function) and `monthDate` (a `Date`), `violet-file-upload`'s `files` (`File` objects), and the element fields of `violet-accordion` and `violet-tree-item`, which are internal.
  - **So beyond today's kit,** each element joins worker views only after its inputs have an attribute or JSON form, element by element (4.2). The calendar, the file upload and the data grid's editors need that work first.

### 0.6 What the measurements decide

- D189's boundary holds in every engine measured, and its cost is small: about 1.7 KB gzip of renderer and 0.6 KB per draft, beside a kit that native apps already load.
- The renderer frame's policy is the copilot frame's plus `img-src data:` and `font-src data:`, with no `style-src` and a classic script (3.2).
- The frame and the host never create a peer connection, and never transfer anything to a worker but one message port (3.5).
- A worker view's kit in phase 7 is the 11 Violet elements apps may already use, plus plain text tags (4.2). It grows one element at a time, as `KIT_ELEMENT_NAMES_V1` does.

## 1. Three milestones and the gate

| Milestone | Steps | What it proves | Needs |
| --- | --- | --- | --- |
| **A, the local builder** | 1 to 10 | The worker app and its renderer; the artifact; `app-create` to `app-export` and `app-import` for one person on the desktop and in a browser; the builder agent; publish to self; the usage view. The exit's first clause ("describes an app … runs sandboxed on the console") and its fourth (`app-export`) | Phases 4, 5 and 6, exited |
| **B, the team** | 11 to 13 | Publish to the team with an owner's approval, install by a second person, revocation, on the hosted lane. The exit's second clause | A; phase 3's hosted criterion and phase 6's M1 and M2, exited |
| **C, declarations** | 14 to 17 | The document type kit, triggers and actions, affordance tests. The exit's last clause | A |

**The gate.** Each milestone's tests are its rows in [section 19](#19-exit-criterion-and-tests); phase 7 exits when every row passes on `main` (step 18). B and C may run in parallel after A. C gates the exit with A and B, as the owner answered [Q5](#q5-scope-do-the-document-type-kit-and-automations-gate-the-exit).

## 2. Units and repository placement

| Unit | Path | Holds |
| --- | --- | --- |
| The renderer | `endpoints/loam/packages/renderer` (`@lushly-dev/loam-renderer`, new) | The renderer protocol's frame side (section 4), the bootstrap, the kit chunk; built as classic scripts into `dist/sandbox/renderer/` |
| The SDK's remote entry | `packages/sdk/src/remote.ts`, exported as `@lushly-dev/loam-sdk/remote` (new) | The author's side of the protocol (4.7) and the handler-worker entry (3.4) |
| The manifest, version 5 | `packages/manifest/schemas/app-manifest.v5.json` (new) | `[view] runtime` (5.3); read by the kernel, `checkApp` and `loam app pack` |
| Artifact commands | `packages/kernel/src/builder/` (new) | The artifact record, its store tables, the `app-*` commands of section 6, the draft instance |
| The builder section | `packages/chrome/src/builder/` (new) | The section's parts (section 7); loaded late, never in first paint |
| The shell-side check | `packages/cli/src/check.ts` (existing `checkApp`) and `packages/kernel/src/builder/check.ts` (new) | Section 9 |
| The builder profile | `packages/kernel/src/copilot/builder.ts` (new) | `BUILDER_TOOLS`, the profile's preamble (section 8) |
| The skills | `.claude/skills/loam-sdk/` and `.claude/skills/loam-builder/` (new), `.claude/skills/loam-design/` (exists); declared in the repository root's `skills/exports.json` | Section 8 |
| Policies | `packages/deployment/src/frame-policy.ts` gains `rendererFramePolicy`; `packages/desktop/src-tauri/src/site.rs` gains `renderer_policy` | 3.2, in one place for each lane, as phase 1's section 13 asked |

No new dependency. The renderer's kit chunk reuses `@lushly-dev/violet-elements` and `@lushly-dev/fast-element`, already the shell's.

## 3. Who wrote a view, and where its code runs (D190 to D192)

### 3.1 The rule (D190)

**Every app whose code comes from the workspace store is a worker app: drafts and published artifacts alike, whoever wrote them.** An app in the deployment's app list, or installed on the desktop by its owner through the trusted host (D63, D148), is deployer-chosen: it keeps D185's frame for its views and D61's frame for its handlers, unless its own manifest declares `runtime = "worker"`, in which case it runs as a worker app too.

- **The source decides, never the id or the manifest.** The kernel's app record gains `source: 'deployment' | 'host' | 'artifact'`, set where the app is loaded. An `artifact` app always runs as a worker app; `app-check` refuses an artifact whose manifest does not say `runtime = "worker"`, and the kernel refuses to load one with `APP_RUNTIME_REFUSED` if one ever reaches it.
- **Why the line is drawn here.** D189 draws it at "a view whose author is not the deployer". The store cannot tell who wrote a file, and the builder's author is an agent "that a prompt or injected content can steer" (D189), so the line is drawn where it can be checked: the source of the code. A deployer who writes a draft gets a worker app too, and makes it a frame app by exporting it and adding it to the deployment (section 11). [Q1](#q1-a-draft-the-deployer-wrote-may-it-run-in-a-frame) asks the owner to confirm.
- **A deployment's app list is unchanged** by this phase: an artifact is never an entry in it (the STATUS question of 2026-11-10).

### 3.2 The renderer frame (D191)

- **Where:** `<sandbox origin>/sandbox/renderer/`, beside `/sandbox/copilot/` and the proxy, from the same deployment. `loam deployment write` already sets the shell's `frame-src` to the sandbox origin; nothing new there.
- **The element:** `<iframe sandbox="allow-scripts" src="<sandbox origin>/sandbox/renderer/index.html">`, with **no `allow-same-origin`, no `allow-forms`, no `allow-popups`, no navigation flag**. Its origin is opaque: it shares no storage with the shell or with another app's frame (phase 5's 3.2).
- **IPC on the desktop.** D153's barrier is phase 5's 3.2 as built, which differs by webview: WebView2 injects Tauri's IPC script into every frame and the barrier is that only the top level's messages are delivered; WebKitGTK and WKWebView inject into the main frame only, and the invoke key stays there. Both hold for a frame whose sandbox is `allow-scripts` alone. P5-A2's IPC counter and the macOS barrier test gain the renderer frame as a fourth shape (P7-A3).
- **Its policy, sent as a header** (built by `rendererFramePolicy(sandboxOrigin, shellOrigin)` on the hosted and static lanes and by `renderer_policy` in `site.rs` on the desktop):

  ```
  default-src 'none'; script-src <sandbox origin>/sandbox/renderer/; worker-src blob:; connect-src 'none'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors <shell origin>
  ```

  `script-src` names the path on the sandbox origin, never `'self'`, which matches nothing in an opaque frame on WebKitGTK (phase 5's S1). There is no `style-src`: measured unnecessary (0.5). There is no `'unsafe-eval'`, so author code that needs `eval` or `new Function` fails with `EvalError` (0.3), and `app-check` refuses both (section 9).
- **Its scripts are classic,** built as IIFE bundles: `bootstrap.js` (the protocol and the worker start) and `kit.js` (the 11 elements), loaded by `<script src>` in that order. A module script would need CORS from the sandbox origin (0.3).
- **What it holds:** the bootstrap, the kit, the tree a worker built, and nothing else. It loads no author code as a script.

### 3.3 The author's worker

- **Start.** The shell sends the frame one message, `{ kind: 'loam.worker-view', code: <the version's view bundle, text>, context: <the host context> }`, transferring **one port, the app port**, to the shell's broker. The bootstrap acts only on a message whose `source` is its parent. It makes its own `MessageChannel` for the **tree port**, starts one dedicated worker from a `blob:` of the code, and posts it one message, `{ kind: 'loam.worker-view', context }`, transferring the tree port's other end then the app port (`event.ports[0]` and `[1]`); the worker never receives another message on its own scope. One worker per open view, never shared: a frame takes one worker view for its life and ignores a second start (step 2).
- **Later host context** (a theme or token change) comes from the parent as `{ kind: 'loam.host-context', context }`; the bootstrap applies it (4.6) and forwards it to the worker on the tree port as `['h', context]`.
- **The worker inherits the frame's policy:** no `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` or `WebTransport`; `importScripts` only from the renderer path, which holds no author code; no `eval`; nested workers only from `blob:`, under the same policy (0.3).
- **What it can reach:** the tree port and the app port. The app port is phase 1's broker (6.2) without MCP Apps' framing: `{ id, call: { name, input } }` to `port.call` under the app's grants, `{ id, result }` back (a `name` is the app's own, and gets the instance's domain, exactly when its manifest declares it, 4.7), and `{ log: { level: 'debug' | 'info' | 'warn' | 'error', text } }` for its console. The worker never gets the shell's journal, another app's port, or a window.
- **Its console.** The SDK's remote entry replaces the worker's `console` methods with ones that post `log` messages. **The broker enforces the limits,** since author code can post on the app port directly: a `log` message over 2,000 characters is cut there, and past 20 a second the rest are dropped and counted, as every other message on the app port is held to phase 1's limits. It keeps the last 200 for `app-draft-log-list` during a preview, and drops them otherwise. **A log line is the author's text,** untrusted, and taints as 3.7 says.
- **Its code** is the version's `view` bundle, built by `app-check` from the draft's files (5.3); the frame never receives the draft's source files.

### 3.4 An outside app's handlers (D192)

D61 runs a view app's command handlers in a hidden handler frame, so its commands work with its view closed. That frame has WebRTC (0.2), so **a worker app's handlers run in a handler worker instead:** a hidden renderer frame, the same element and policy as 3.2, whose bootstrap starts one worker from the version's `handlers` bundle and gives it only the app port, with phase 1's 6.3 rules otherwise unchanged (`callId` binding, `HANDLER_NO_CALL`, 10 s to ready and 30 s per call). A worker app thus never runs author code in a frame, with a view or without one. Section 12 of phase 1 and D61 are amended to say so.

**The handler frame (step 3)** is `handlers.html`, beside the renderer frame's page under the same path and policy, and it loads only `handlers.js`: no renderer and no kit, since a handler worker has no tree. The shell sends it one message, `{ kind: 'loam.worker-handlers', code: <the version's handlers bundle, text> }`, transferring one port, the app port. The frame acts only on that message from its parent, once: it starts one dedicated worker from a `blob:` of the code and posts it `{ kind: 'loam.worker-handlers' }`, transferring the app port alone (`event.ports[0]`). Over that port the worker speaks phase 1's 6.3 protocol unchanged: it answers `ping` and `dev.loam/handler-call`, each call with its own transferred port (D201) on which its `dev.loam/store` and `tools/call` requests go, and it notifies `dev.loam/handlers-ready` with `{ sdk: 1, commands }`, the commands named without the app's domain (4.7). Its console goes to the app port as `{ log }` lines, as a view's does (3.3).

### 3.5 What the frame and the host never do

- **Never create an `RTCPeerConnection`**, and never transfer to a worker anything but the app port of 3.3 and the tree port the frame made. A worker has `RTCDataChannel` and, in Chromium and Firefox, `RTCRtpScriptTransformer`; both are reachable only through a window that made a peer connection (0.3). P7-A3 asserts the built `bootstrap.js` holds none of `RTCPeerConnection`, `RTCDataChannel`, `RTCRtpScriptTransform`, `createDataChannel`, `eval(`, `new Function` or `import(`, as P5-A2 does for the copilot's.
- **Never act on a `window` message** but the parent's two kinds above, and never on one from a worker.
- **Never apply anything outside the allow-list** (4.2). Every lookup is in a `Map` or by own property, so `constructor` or `toString` is never a tag, attribute, event or method.
- **Never navigate, open a window or submit a form;** the sandbox flags and `form-action 'none'` make each impossible as well.

### 3.6 The three lanes

- **Hosted and static:** the deployer's sandbox origin serves `sandbox/renderer/` with `rendererFramePolicy`'s header; `loam deployment write` copies the renderer's `dist` beside the proxy and the copilot frame, as it does those today.
- **Desktop:** `loam-sandbox://localhost/sandbox/renderer/` with `renderer_policy`.
- **Engines.** The rule holds everywhere: in WebKitGTK, which has no `RTCPeerConnection` at all, worker apps are as they are elsewhere. **If a renderer frame cannot start a worker in an engine,** worker apps are not offered there, with `APP_WORKER_UNAVAILABLE`; nothing falls back to a frame.

### 3.7 Taint and the person's data (D199)

- **Every artifact is a taint source, whole, and so is every worker app from one.** Phase 5's 5.3 taints a session from content of mounts and from apps holding it. An artifact's files are written by an agent a prompt can steer, or imported from outside, so the source is the artifact itself (`artifact:<id>`), and everything carrying its text is content from it:
  - `app-draft-read`, `app-check`'s report (its `manifest` and its messages quote the draft's titles, descriptions, ids, paths and, for a manifest that does not parse, its lines), `app-export`, `app-version-list` (manifests and changelogs), and `app-artifact-get` and `app-artifact-list` (titles, descriptions and the report);
  - the shell's catalog reads whenever their result names one of its instances: `app-command-list`, `app-instance-list`, `app-instance-refresh`, `app-get`, `app-list` and `palette-search` (the `CATALOG_READS` that phase 5 already taints for a mounted `whole` instance, `late/copilot-wiring.ts`), since they return its titles, descriptions and grant reasons. The kernel maps an instance whose app record's `source` is `artifact` to `artifact:<id>` as it maps a mounted instance to its own id;
  - every answer of an instance's own code to a copilot call, an `app-selection-get` of its selection, a notice it pushed, an attachment read from it, every `app-draft-log-list` entry, and (milestone C) every event it publishes into an automation.

  - **every record it writes:** each document, project, setting, event, notice, overlay and status item an artifact's instance creates or changes through a shell call keeps a provenance row `artifact:<id>`, written before the write as phase 5's T20 rows are (`copilot-app-taint`), and any shell read whose result carries such a record (`document-*`, `project-*`, `setting-*`, `event-list`, `notification-list`, `overlay-list` and the rest) taints the session by that artifact. Phase 5's 5.3 will mark records an app wrote only at the copilot's read, by the mounts the writing instance holds (D200; not yet built, tracked by [#4326](https://github.com/lushly-dev/afd/issues/4326)); for an artifact, whose author is the untrusted party at first hand, the artifact itself is the source and its records pass on. **It passes on as T20's rows do:** an app instance that receives a shell result carrying such a record, through a copilot call or its own activation client, gains a `copilot-app-taint` row for that artifact, so its later answers, selection and attachments taint too. A record an automation writes from an artifact's event (13.2) carries the artifact's row, since the run was tainted by it. Provenance rows outlive the artifact: deleting it deletes its store namespaces, never its rows, and its id is never reused.

  A preview's instance and an installed copy are that artifact's source too.
- **Its commands carry no prose to a copilot.** Phase 5's 4.5 shows an app's commands with their own descriptions, which for an artifact are the author's text, read by every session that lists them, tainted or not. So an artifact's instance is described as 4.5 describes a `whole` mounted instance: each command by its name and a shell-written line ("A command of <instance id>, an app built in this workspace"), where the instance id is the slug `INSTANCE_ID_PATTERN` limits, never the plugin's title, its input schema with only structural keywords kept. **An artifact's manifest is an allow-list:** `app-check` accepts only the keys in `ARTIFACT_MANIFEST_KEYS` (`kernel/src/builder/check.ts`): the plugin's identity, title and domains; `commands[]` with only the core schema's `name`, `title`, `description`, `effects`, `input_schema` (inline, or a path inside the draft), `destructive`, `undoable` and `expose` (`spec/plugin-manifest.core.v2.json`'s `command`, whose required keys are `name`, `description`, `effects` and `input_schema`; mutation is derived from `effects`, as everywhere). Every other command key is refused, `category`, `tags`, `returns`, `requires`, `contexts`, `confirm_prompt`, `examples`, `approval`, `errors` and `tool_meta` among them; the shell writes a destructive command's confirmation itself; `grants` with their reasons; `[view]` and `ui.resources`; and, once milestone C's amendment adds them, its document types and automations. Every other key is refused with `APP_MANIFEST_KEY_REFUSED`, `[[agents]]`, `contexts[]`, `skills[]`, `pipelines`, `tool_meta` and `examples[]` among them, and so is a key a later manifest version adds until this list names it. A person reads the author's titles and descriptions in the console, the palette and the approval view; a model reads them only through a catalog read, which taints (above). What still reaches a model is names: command names, property names and `enum` values, each held to phase 5's identifier rule (`^[A-Za-z0-9_.-]{1,64}$`), with at most 32 `enum` values per property for an artifact (section 17). A deployment app declaring `runtime = "worker"` is not an outside author's and is governed by 5.3 as any app is. Because reading an artifact taints, text an injection left in a draft's files taints every later session that reads it, whichever session wrote it; no flag on the artifact is needed.
- **The draft's own loop keeps its modes (the one exemption).** 5.3 lowers every mutation of a tainted session to `ask`, which would ask once per write in the builder's loop. So, as 5.3 lets a `per-part` source keep its own mutations, the non-destructive commands on one artifact (`app-draft-read`, `app-draft-write`, `app-check`, `app-preview` and `app-draft-log-list`) keep section 6's modes **while all three hold:**
  - the session is a builder-profile session, and the artifact is the one the kernel stored on the session at `copilot-session-start` (never one named by a later input);
  - every taint source of the session is that artifact. Any other source, by any of 5.3's ways (a mount, another app or one holding another's content, an attached link, a confirmation's stored outcome), ends the exemption for the session's life;
  - the draft's manifest, at the revision being written or previewed, grants nothing but `store`, `clock` and `random`.

  Every other mutation is lowered as 5.3 says, and `app-publish`, `app-version-restore` and `app-artifact-delete` are `ask` regardless. **Why it is safe:** such a draft has no network (3.3) and no grant to the person's data. Its port still offers every app the shell's grant-free calls (toasts, prompts, dialogs, modals, popovers, notices, status items, selection, `shell-open`, `kernel/src/types.ts:547-578`), and a prompt could ask the person for a secret. So **a preview the person has not confirmed may call only an allow-list:** its granted `store`, `clock` and `random`, and `scope-get`, `appearance-get`, `overlay-list` and `overlay-dismiss` of its own; every other call `appCallable` (`kernel/src/apps/port-callable.ts`) offers, and any a later interface adds, is refused with `APP_PREVIEW_UNCONFIRMED`. **Its view tab stays closed** until confirmed, since a view could draw its own "enter your key" field; the stage shows the console, whose forms the person fills deliberately. The stage offers "Run with my confirmation", which confirms it (the next rule's baseline). So an unconfirmed narrow preview reaches only its preview store, and steering the loop changes only that draft and that store. A draft with `documents`, `projects`, `settings` or `events` could reach the person's data, so its loop asks.
- **The hand-off carries no text.** "Build me an app" in an ordinary session calls `app-create` and opens the builder, whose session starts new, with only the artifact's id; the title and description it shows are the artifact's content, so taint from the ordinary session's other sources does not cross.
- **Its store is the person's, never shared.** A worker app's `store` grant is keyed by **artifact id and person**, not by instance: two people who installed the same version have two namespaces, and the author's own copy reads only the author's. A preview has its own namespace, `(artifact, person, preview)`, which no version carries. Artifact ids are never reused. Deleting an artifact deletes its author's namespaces and its previews'; **another person's installed copy and its namespace stay** until that person uninstalls it, and an artifact with a team version that is approved and not revoked cannot be deleted (`APP_ARTIFACT_INSTALLED`) until an owner revokes it (section 10). A store shared between the people of a team is not in phase 7 (section 18). Its write is `put`, `AppStoreV1`'s, and no other name (4.7; the owner's decision of 2026-12-06).
- **What it may read is shown before an agent runs it.** Each artifact keeps, per person, the **baseline** of the last preview that person confirmed: its grants, commands and bundles' digest. Only a confirmation sets it; a preview opened at `act` never does. `app-preview` from the builder agent is `ask` whenever the revision's grants or commands differ from the baseline, and, in a tainted session, whenever its digest differs from the baseline's and it holds any grant beyond `store`, `clock` and `random`. So code that never ran with the person's confirmation never runs on their data unasked, however many narrow revisions came between. The confirmation lists the grants with their reasons, the commands and what changed in the code since the baseline (section 6). A write ends the running preview; it opens again only through `app-preview`.

## 4. The renderer protocol (D191)

### 4.1 Messages

A worker sends **batches** on the tree port, each `{ seq, ops, part?, parts? }` with `ops` a JSON array of the operations below. Node `0` is the view's root. Ids are positive integers the worker chooses, unique within its tree.

- **Order (D203).** The first batch's `seq` is 1 and each next is one more. A batch whose `seq` repeats, falls or **skips one** is refused whole with `['x', 'batch', { seq }]` and changes nothing, and the `seq` expected next stays the same, so a stray post cannot move the SDK's stream (**the gap decided by the owner 2026-12-06:** fail closed, as a repeat or a fall). A batch refused for its size (`limit`, over 1,000 operations) or its rate (`rate`) still takes its `seq`; a malformed one does not, and is refused with `batch` and `{ seq: null }` when it had no `seq`.
- **A resync** is `parts` batches with consecutive `seq`s and `part` 1 to `parts`. Each is checked and applied as it arrives to a detached tree, which replaces the live one when the last part arrives; a part out of order, or a batch without `part` arriving mid-resync, abandons it with `batch`.
- **Refusals** of a whole batch are `['x', reason, { seq }]`; of one operation, `['x', reason, operation]`. A refused `m` still answers `['mr', callId, null]`, so a caller never waits.

| Operation | Shape | Effect |
| --- | --- | --- |
| Create | `['c', id, tag]` | Creates an element of an allowed tag, not yet attached |
| Text | `['t', id, text]` | Creates a text node, or sets an existing node's `textContent` |
| Attribute | `['a', id, name, value \| null]` | Sets or removes an allowed attribute |
| Property | `['p', id, 'value' \| 'checked', string \| boolean]` | Sets the live `value` (a string) or `checked` (a boolean) of an element whose manifest declares that attribute |
| Insert | `['i', parent, id, before \| null]` | Inserts or moves a node; never a node into its own subtree, never the root |
| Remove | `['r', id]` | Detaches a node and forgets it and its subtree's ids |
| Listen | `['l', id, type]` | Forwards events of an allowed type on that node |
| Call | `['m', callId, id, method]` | Calls an allowed method with no arguments, answers `['mr', callId, boolean \| null]` |

The renderer answers on the same port with events `['e', id, type, payload]`, method results, host context `['h', context]` (3.3) and refusals `['x', reason, operation]` (4.5). Setting the `value` attribute does not change what a person has typed; the property operation does, so an author resets a field with `p`.

### 4.2 The allow-list

- **Tags:** the 11 Violet elements of `KIT_ELEMENT_NAMES_V1` (`WORKER_KIT_ELEMENT_NAMES_V1`, below), and `div`, `span`, `p`, `h1` to `h3`, `ul`, `ol`, `li`, `section`, `header`, `footer`, `strong`, `em`, `label`, `form`. Nothing that loads (`img`, `video`, `audio`, `iframe`, `object`, `embed`, `link`, `script`, `style`, `svg`, `canvas`, `a`, `base`, `meta`).
- **Attributes:** for a Violet element, the `attributes` its custom-elements manifest declares, **except `autocomplete`**, and with `type` on `violet-text-field` limited to `text`, `search`, `email`, `number`, `tel` and `url`, so a draft cannot ask the browser by attribute to fill credentials or payment details into it. A browser's autofill also guesses from `name`, `label` and `placeholder`, which stay allowed; P7-A2 records whether any engine offers autofill in a renderer frame with a field labelled for a card number or a password, and if one does, the renderer sets `autocomplete="off"` on every field itself. For every allowed tag, `slot`, `role`, `hidden`, `title`, `lang`, `dir`, `tabindex`, `data-part` and the other `aria-*` attributes, which take no ids.
- **Ids, scoped.** `id`, `for` and every IDREF attribute of ARIA (`aria-labelledby`, `aria-describedby`, `aria-controls`, `aria-owns`, `aria-activedescendant`, `aria-errormessage`, `aria-details`, `aria-flowto`) are allowed with values of `[a-z][a-z0-9-]{0,63}` (space-separated where the attribute takes a list). The renderer prefixes each with the tree's own prefix (`t<n>-`), so labels and descriptions work and a worker cannot name an element outside its tree.
- **Never:** `class`, `style`, `on*`, `href`, `src`, `srcset`, `action`, `formaction`, `xlink:*`.
- **The list is generated** at build time from `custom-elements.json` into `packages/renderer/src/allow.generated.json`, with the exceptions above applied, and checked in; a test fails when the manifest and the file differ, as other generated files do.
- **Its own list.** `KIT_ELEMENT_NAMES_V1` also holds `loam-list`, `loam-status-item` and `loam-embed`, which worker views leave out (0.5), so the SDK gains `WORKER_KIT_ELEMENT_NAMES_V1`, the 11 Violet names. An element joins it by an SDK minor, after a check that each of its inputs has an attribute or JSON form (0.5).

### 4.3 Events

Allowed event types: `click`, and the events each Violet element's manifest declares (`input` and `change` on the fields and the select, `change` on the checkbox and switch, `request-select` on an option; `measurements/renderer/allow.json`). The payload is `{ value?, checked?, detail? }`: `value` and `checked` read from the element when they are a string or a boolean, and `detail` only when it is `null`, a string, a number or a boolean. No event object, node or function crosses.

### 4.4 Methods

`focus`, `checkValidity`, `reportValidity`, `show` and `hide`, on an element that has them, with no arguments. The answer is the boolean the method returned, or `null`. **`focus` runs only while the renderer frame's document has focus** (`document.hasFocus()`); otherwise it is refused with `focus`, so a worker cannot pull a person's typing into its frame from elsewhere in the shell.

**A call through a resync answers `null`** (the owner's decision of 2026-12-06, [#4501](https://github.com/lushly-dev/afd/issues/4501), for a backlog's resync). A method call still waiting when the SDK's resync of a backlog over 1,000 operations (4.7, D203) rebuilds the tree from its mirror answers `null` and is never sent, whether or not its element survives: a call keeps no place among the operations. An author who still needs it calls again. The SDK applies the same rule to the resync after a batch the renderer refused whole, whose own calls answer `null` already (4.1); that case is #4501's reading, consistent with 4.7, not the owner's words.

### 4.5 Limits

5,000 live nodes per tree; 4,096 characters per text or attribute value; 1,000 operations per batch; 64 batches per second, the excess refused with `rate` until the next second. Each refusal is one `['x', reason, operation]` message to the worker (`tag`, `attr`, `value`, `node`, `insert`, `event`, `method`, `focus`, `batch`, `limit`, `rate`), with at most 100 refusals reported per second; the rest are counted. **A batch's own refusal is always reported** (`['x', reason, { seq }]`), outside that cap, which counts operations' refusals only, so a worker never believes a refused batch applied (the owner's decision of 2026-12-06, [#4501](https://github.com/lushly-dev/afd/issues/4501)). The renderer journals nothing; during a preview, refusals join the draft's log (3.3). The journal's own budget stays [#710](https://github.com/lushly-dev/afd/issues/710)'s.

### 4.6 Tokens, fonts, theme and focus

The host context carries phase 1's 6.2 payload: `dev.loam/tokens` (the 104 component tokens; design.md's token contract), `styles.css.fonts` (the shell's faces as `data:` URLs, under `font-src data:`), the theme and `color-scheme`. The bootstrap applies tokens as custom properties on the root with `style.setProperty` and the faces through a constructable stylesheet, so no `style-src` is needed. Focus and colour scheme follow the design's rules for a view (design.md, "The second type (phase 2 step 13)"): the ring is `size.space.xs` of `color.focus.ring`, `Highlight` under forced colors, and the frame sets `color-scheme` from the host context's `theme`. Keyboard focus enters and leaves the frame as it does a view frame's.

### 4.7 The author's side

`@lushly-dev/loam-sdk/remote` exports:

- `connectWorkerView(onReady)`, an element type with `setAttribute`, `removeAttribute`, `setValue`, `setChecked`, `append`, `remove`, `on(type, listener)` and `call(method)`, and an `h(tag, attributes, ...children)` helper;
- `client` (the app port's `call`, `LoamClientV1`'s shape) and `context` (the host context and its changes);
- `serveWorkerHandlers(definition)` for 3.4;
- **the app's own commands are named without their domain:** `serveWorkerHandlers({ 'item-add': … })` and `client.call('item-add', …)`, and the broker adds the instance's domain. **A name is the app's own exactly when its manifest declares it** (as `<domain>-<name>`); only those get the instance's domain, and any other name a view's `client.call` gives, `document-list` say, is the shell's as written (the owner's decision of 2026-12-06, [#4501](https://github.com/lushly-dev/afd/issues/4501); the broker's side is step 6's). So `app-check` refuses an app command whose name without its domain is a shell command's (`SHELL_COMMAND_NAMES`), with `APP_COMMAND_CONFLICT` (section 9). A worker app has no `calls` grant (section 9), so it names no other app's command, and a renamed copy (11.2) runs unchanged;
- the replaced `console` of 3.3.

Operations made before the next microtask are posted then as one batch, so an `await` between two operations sends two. The prototype's author side is 578 bytes gzip (0.4).

**As built by step 3** ([#4441](https://github.com/lushly-dev/afd/issues/4441)): an element also takes `setText(text)`, 4.1's text operation on an element, which replaces its children; the view's root takes `append` only, and a removed element is never used again. The runtime keeps a mirror of the tree; over 64 batches in any second it holds the rest and sends them, joined in order, as the next `seq`; a backlog over 1,000 operations, and any batch the renderer refuses whole from the latest resync on, is answered by one resync built from the mirror, its method calls answering `null` (4.4; step 3 sent the calls still waiting after the resync, and #4501 answers them `null` instead: for a backlog's resync as the owner decided, after a refused batch by #4501's reading). A handler's `ctx` is D205's: `traceId`, `scope`, `config` and `client`, bound to the call; `now()` with `clock` and `random()` with `random`; `store` (`get`, `put`, `delete`, `list`) with `store`, whose write is `put` alone (**the owner's decision of 2026-12-06**: step 3's `set` alias is dropped, and Groceries' handlers call `put`); `documents` (`get`, `list`, `links`) with `documents` and `events.list` with `events`, each answering a `CommandResult`. A throw answers `HANDLER_THREW` as phase 1's 9.7 has a frame's answer (**the owner's decision of 2026-12-06**, D205): the result says only ``The handler of `x` threw.``, with what was thrown (an error's name and message, never a stack) on the app's console and not in the journaled result; a result that cannot cross the call's port is `HANDLER_RESULT_INVALID`. In a handler worker the module's `client` has no call to stand in for, and answers `HANDLER_NO_CALL`.

**As built by step 6** ([#4502](https://github.com/lushly-dev/afd/issues/4502)): the broker tells an app's own commands from the shell's by the owner's rule of 2026-12-06: a name the manifest declares (without its domain) is the app's own, given the domain and refused with `VIEW_CALL_REFUSED` when its `tool_meta.ui.visibility` leaves out `app`; any other name is a shell command, run under the app's grants. Since a manifest has exactly one domain and every command's name begins with it, two commands never share a name without it. A worker app has no `calls` grant, so the kernel refuses another app's command with `app-call-refuse` whatever the manifest says. The broker refuses a message over `messageBytes` whole (`INPUT_TOO_LARGE`), as the frame's channel does. The SDK's worker store writes with `put` alone; `set` is gone from `AppStoreV1`'s worker side.

## 5. The app artifact (D193)

### 5.1 The record

```ts
interface AppArtifactV1 {
	id: string; // `art_` and 20 base32 characters; never reused
	instance: string; // its app's instance id and plugin id (5.3)
	title: string;
	owner: string; // the person who created it
	draft: 'editing' | 'checked'; // the working copy, at `revision`
	publication: 'none' | 'self' | 'team' | 'revoked'; // the widest live version
	revision: number; // the draft's, +1 per write
	files: Record<string, string>; // the draft's files, path to text (5.3)
	check: AppCheckReportV1 | null; // the latest check of `revision`, or null
	versions: number; // how many versions exist
	createdAt: string;
	updatedAt: string;
}

interface AppVersionV1 {
	artifact: string;
	version: number; // 1, 2, 3 …
	digest: string; // `sha256-` and the base64 digest of the canonical file map, both bundles and the SDK remote entry's version
	manifest: unknown; // the check report's `manifest`
	files: Record<string, string>; // the draft's files at publication, immutable: restore, export, the approval diff and install's re-check read these
	bundles: { view?: string; handlers?: string }; // built by app-check (5.3)
	changelog: string; // 1 to 2,000 characters
	publishedBy: string;
	audience: 'self' | 'team';
	approval: { state: 'none' | 'pending' | 'approved' | 'declined'; by?: string; at?: string; reason?: string };
	revoked?: { by: string; at: string; reason: string };
	at: string;
}
```

### 5.2 States

Two independent fields, so a write never hides what is published.

- **`draft`:** `editing` → `checked` when `app-check` passes at the current revision; any write or restore returns it to `editing`.
- **`publication`:** `none` → `self` when `app-publish` makes the first version; → `team` while one approved team version is not revoked (milestone B); → `revoked` when every published version is revoked. A later self version after `revoked` returns it to `self`.

A version's `files`, `bundles`, `manifest` and `digest` never change. Its `audience`, `approval` and `revoked` record what has since been decided about it: `app-publish-team` marks a self version for the team, an owner's answer sets `approval`, and revocation sets `revoked` (section 10). P7-A7's immutability is of the first four.

### 5.3 The manifest and the files (D194)

- **Manifest version 5** adds one key, `[view] runtime = "frame" | "worker"` (default `"frame"`). With `"worker"`: `[view] handlers` names a built `.js` bundle (version 4 requires `.html`), each `ui.resources[].path` names a built `.js` view bundle, and an app with no `ui.resources` is a headless worker app, its commands served from its handlers. `plugin.kind` stays `"view"`; D59's kinds are unchanged.
- **The instance id** is the plugin id, which `app-create` derives from the title within `INSTANCE_ID_PATTERN` (`^[a-z][a-z0-9]{0,31}$`), adding digits when one is taken by another artifact or a loaded app, or is reserved (`isReservedPluginName`, `manifest/src/read-plugin.ts:107`, which holds the shell's domains). `plugin.domains` is `[plugin.id]` (D59). If a deployment later loads an app with the same id or domain, **the artifact is the one refused**, with `APP_INSTANCE_CONFLICT`, and the builder offers to rename it.
- **What a draft holds:**

  | Path | Holds |
  | --- | --- |
  | `loam-app.toml` | The manifest, version 5, `runtime = "worker"`, `[view] handlers = "dist/handlers.js"` and, with a view, one resource at `dist/view.js` |
  | `src/view.js` | The view's entry, when there is one |
  | `src/handlers.js` | The handlers' entry |
  | `src/*.js` | Other modules |
  | `README.md` | What the app does |
  | `tests/affordance.json` | Milestone C's prompts (13.3) |

  Text only, UTF-8. `dist/` is never in the draft: `app-check` builds it.
- **JavaScript, not TypeScript.** The shell carries no TypeScript compiler (a type checker is several megabytes, and phase 1 kept Node built-ins out of `checkApp`). Drafts are ES modules with JSDoc types; `app-export` writes the same files. The owner chose this over TypeScript with an in-shell type stripper ([Q2](#q2-language-must-drafts-be-javascript)).
- **Imports:** relative paths inside the draft, and `@lushly-dev/loam-sdk/remote` only. Anything else is an `app-check` refusal.
- **Bundles.** `app-check` links the modules into two classic-script bundles, `view` (from `src/view.js`) and `handlers` (from `src/handlers.js`), with a linker of about 200 lines in `kernel/src/builder/link.ts` that resolves the draft's relative imports into one function scope; no third-party bundler. The SDK's remote entry is prepended from the shell's own copy, whose version the digest includes.
- **Limits:** 200 files, 256 KiB per file, 2 MiB per draft, 20 versions kept per artifact (the oldest version that is not an approved team version is dropped first; an approved team version is never dropped while installed), each holding its own copy of the files. Over a limit: `APP_ARTIFACT_LIMIT`.

### 5.4 Where it is kept

The workspace store (the store a workspace's records already live in on each lane), tables `app_artifact` and `app_artifact_version`, written only by section 6's commands. A worker app's own data is in its store namespaces (3.7).

## 6. Commands (milestone A, exact)

All are shell commands in the `app` domain, new in this phase, journaled, with `CommandResult` errors that carry a `suggestion`. "Agent" says whether the builder agent and the agent interface may call it, and the default autonomy mode for them.

| Command | Input | Output | Mutation, undo | Agent |
| --- | --- | --- | --- | --- |
| `app-create` | `{ title: string (1–80); description?: string (≤500); headless?: boolean }` | `{ artifact: AppArtifactV1 }` with the starter files of 5.3 | Yes; undo deletes it while it has no version | Yes, `act` |
| `app-import` | `{ files: Record<string, string>; title?: string }` | `{ artifact; renamed?: { from: string; to: string } }`: a new artifact from an exported package, renamed when its id is taken (11.2); `artifact` is its record without `files`, as `app-artifact-get` shows it (step 10) | Yes; undo deletes it while it has no version | Yes, `ask` |
| `app-import-chunk` | `{ importId: string; seq: number; files: Record<string, string> }` (D215) | `{ importId; seq; files: number; expiresAt: string }`: the part held for `app-import-finish`, with how many files the import holds | Yes; no undo (nothing exists until `app-import-finish`) | Yes, `act` |
| `app-import-finish` | `{ importId: string }` (D215) | As `app-import` | Yes; undo deletes it while it has no version | Yes, `act` |
| `app-artifact-list` | `{ owner?: 'me' \| 'all'; publication?: 'none' \| 'self' \| 'team' \| 'revoked' }` | `{ artifacts: Array<{ id; title; draft; publication; owner; versions; updatedAt }> }` | No | Yes |
| `app-artifact-get` | `{ artifact }` | `{ artifact: AppArtifactV1 }` without `files` | No | Yes |
| `app-draft-read` | `{ artifact; paths?: string[] }` | `{ revision; files }` | No | Yes |
| `app-draft-write` | `{ artifact; expectedRevision: number; files: Record<string, string \| null> }` (`null` deletes) | `{ revision }` | Yes; undo restores the previous revision's files | Yes, `act` for a draft the session's person owns; in a tainted session, only under 3.7's exemption |
| `app-check` | `{ artifact }` | `{ report: AppCheckReportV1 }` (section 9); on a pass, `draft` becomes `checked` | Yes (the state); no undo | Yes, `act` |
| `app-kit-list` | `{}` | `{ elements: Array<{ tag; attributes; events; methods }> }`: 4.2's allow-list | No | Yes |
| `app-preview` | `{ artifact; revision: number }`: the checked revision the caller saw | `{ instance }`; opens the checked draft on the console stage (7.2) | No (session state only) | Yes: `ask` when the grants or commands differ from the person's confirmed baseline for this artifact, or, in a tainted session, its bundles differ from the baseline's under a grant beyond `store`, `clock` and `random` (3.7); else `act`, with person-facing calls refused until confirmed |
| `app-draft-log-list` | `{ artifact; since?: string }` | `{ entries: Array<{ at; level; text }> }`: the preview's console and the renderer's refusals, the last 200; tainted (3.7) | No | Yes |
| `app-publish` | `{ artifact; revision: number; changelog: string }` | `{ version }`: the `AppVersionV1` without `files` and `bundles` (amended 2026-12-07 by step 8), audience `self`, installed for its owner | Yes; no undo (a version is immutable) | Yes, `ask`. The confirmation shows the grants with their reasons, the commands, and the code's diff against the person's confirmed baseline (3.7) and against the last version |
| `app-version-list` | `{ artifact }` | `{ versions: AppVersionV1[] }` without `files` and `bundles`, oldest first (amended 2026-12-07 by step 8: a list of up to 20 versions of up to 2 MiB each does not fit a result; restore and export read the files) | No | Yes |
| `app-version-restore` | `{ artifact; version }` | `{ revision }`: the draft's files become that version's | Yes; undo restores the previous revision | Yes, `ask` |
| `app-export` | `{ artifact; version?: number }` | `{ name: string; files: Record<string, string> }` (11.1) | No | Yes |
| `app-usage-get` | `{ instance; since?: string }` | Section 12 | No | Yes |
| `app-artifact-delete` | `{ artifact }` | `{}`; refused with `APP_ARTIFACT_INSTALLED` while a team version is approved and not revoked (3.7) | Yes; destructive, no undo once confirmed | `ask` at most, as every destructive command (phase 5's 6.1) |

- **A confirmation is for the snapshot shown.** `app-preview` and `app-publish` name the checked `revision` the caller saw, so the confirmation's key, which hashes the input (`kernel/src/settings/confirmations.ts:186`), binds that revision; when the draft has moved on by the time either runs, it is refused with `APP_REVISION_CONFLICT` and nothing opens or publishes.
- **Team publication is a separate command,** `app-publish-team`, in milestone B and in `HUMAN_COMMANDS` (section 10), because the human and owner checks go by command name (`humanOnly`, `kernel/src/late/index.ts:186`): no input value of `app-publish` reaches a team.
- **Errors** (section 16): `APP_ARTIFACT_NOT_FOUND`, `APP_VERSION_NOT_FOUND`, `APP_INSTANCE_NOT_FOUND`, `APP_REVISION_CONFLICT` (with the current revision in `details`), `APP_ARTIFACT_LIMIT`, `APP_CHECK_FAILED` (`app-preview` or `app-publish` before a pass), `APP_NOT_OWNER`, `APP_INSTANCE_CONFLICT`, `APP_RUNTIME_REFUSED`, `APP_WORKER_UNAVAILABLE`, `APP_IMPORT_INVALID`, `APP_ARTIFACT_INSTALLED`, `APP_PREVIEW_UNCONFIRMED`, and `app-check`'s refusals of section 9 (`APP_MANIFEST_KEY_REFUSED` among them). **Order:** a stale `revision` on `app-preview` or `app-publish` is refused with `APP_REVISION_CONFLICT` before the check is read, so the caller learns first that the draft moved on.
- **Scope.** An artifact belongs to the workspace, not to a project; a preview opens in the person's current scope.
- **Who sees a draft:** its owner. On the hosted lane an owner of the workspace sees every artifact's record and versions, not its draft files, until it is published to the team.
- **Exposure:** every command is `expose.palette` and `expose.agent`. The reads are `expose.mcp` and `expose.cli` but are not added to `HOSTED_MCP_COMMANDS` or `DESKTOP_MCP_COMMANDS` in phase 7, so neither server serves them yet; the mutations are neither.

## 7. The builder section and the console stage

### 7.1 From New

The New menu's only entry, App (proposal, line 139), runs `app-create` with the title the person types and opens the builder on the new artifact. The builder has three regions on phase 0's compositions: a list of the person's artifacts (sidebar), the stage (main), and the copilot panel in its `builder` profile (inspector; section 8). No code editor in phase 7: a person reads files in a read-only file view, and changes them by asking the agent, or by exporting and importing.

### 7.2 The stage

- **The console is the first stage** (D48): `app-preview` loads the checked draft as a worker app (source `artifact`) in this person's session only, **beside any installed copy of the same artifact**. The kernel keys a worker app's port by `(instance, copy)`, where `copy` is `installed` or `preview` (today's broker resolves one port per instance, `kernel/src/apps/operations.ts:237`; step 6 changes it). A preview's commands are registered only in the stage's console and the builder session's tools, never in the app registry, so a call by name from anywhere else reaches the installed copy; the two have separate handler workers and store namespaces (P7-A4), and the stage shows phase 1's console for it, its commands as forms from their input schemas, run through the handler worker (3.4).
- **When the manifest has a view,** the stage shows a tab beside the console with the worker view in a renderer frame.
- **The check result** stands above the stage: each refusal and warning with its suggestion, and an "Ask the builder to fix" action that sends the findings to the agent as a message.
- **A preview is never installed.** It ends when the person leaves the builder or the draft is written again; it opens again only through `app-preview` and its rules (3.7).

**As built by step 7** ([#4563](https://github.com/lushly-dev/afd/issues/4563)): the builder is a shell section, `section-open { section: 'builder', path: <artifact> }`, at `<workspace>/~/builder[/<artifact>]`. Its list of the person's artifacts is in main beside the stage, not in the sidebar, and the copilot's `builder` profile is step 9's, so the section has no inspector of its own yet; New's App, its last entry after phase 2's document types (7.1's "only entry" predates them), opens the section on a title field rather than prompting, so `app-create` runs from the person's own Create. "Run with my confirmation" counts only a trusted click, since a preview's confirmation is the person's (3.7), and the stage reaches the preview through two kernel members, `previewView(artifact, scope)` (the view's broker, or the refusal that says why not) and `previewEnd(artifact)`, which leaving the builder or opening another artifact calls. An agent's unconfirmed `app-preview` replaces the person's copy, so the kernel's preview now refuses its view as unconfirmed before saying whether it has one, and the stage drops its run on that refusal. The console lists the commands the draft exposes to the palette and refuses `event-list`, since a preview keeps no events of its own. "Ask the builder to fix" waits for step 9's builder session. Each of these is a [follow-up](#follow-ups).

## 8. The builder agent (D195)

- **What it is:** the person's own copilot session in a **`builder` profile**, not a delegated specialist. `copilot-session-start` gains `profile?: 'builder'` and `artifact?: string`; the builder starts its panel's session with both. A delegation would start from a fresh context with no way to ask the person, and building is a conversation. From the ordinary copilot, "build me an app" leads to `app-create` and then `shell-open` of the builder, which starts the profile's session.
- **Phase 5's specialist rules are unchanged.** `FORBIDDEN_SPECIALIST_DOMAINS` keeps `app`, so no app's or pack's specialist can name an `app-*` command; the profile is not a specialist and needs no exception to that gate.
- **Its tools:** the session's usual tool list, plus the frozen constant `BUILDER_TOOLS`. An ordinary session's list leaves out every `app-*` command of section 6 but `app-create`, `app-artifact-list`, `app-artifact-get` and `app-usage-get` (the frozen `BUILDER_ONLY_TOOLS` in the same file, the difference); the profile adds them back. `BUILDER_TOOLS` is in `kernel/src/copilot/builder.ts`: `app-create`, `app-import`, `app-artifact-list`, `app-artifact-get`, `app-draft-read`, `app-draft-write`, `app-check`, `app-kit-list`, `app-preview`, `app-draft-log-list`, `app-publish`, `app-version-list`, `app-version-restore`, `app-export`, `app-usage-get`, `app-artifact-delete` (`ask`). **No** human or owner command, no terminal, no file system, no `http`. Every call goes through phase 5's 6.1, with section 6's defaults.
- **Its budget:** the session's own turn budget (40 calls by default, `copilot/types.ts:299`), unchanged.
- **Its skills.** `loam-sdk` (the app contract, `loam-app.toml` version 5, commands and schemas, grants, the remote entry), a worker-view excerpt of `loam-design`, `.claude/skills/loam-design/references/worker-views.md` (new: which of the 11 elements to use for what, their appearances, layout with plain tags and `data-part`, labels and focus; the skill's chrome CSS does not apply to a worker view, which has no `class` or `style`) and `loam-builder` (the loop: write, check, read findings, preview, read the draft's log, ask the person, publish with a changelog; and what it must never do: write outside a draft, or ask to publish to the team, install, approve or revoke). Their sources are `.claude/skills/loam-sdk/SKILL.md`, `.claude/skills/loam-builder/SKILL.md` and that reference, declared in the repository root's `skills/exports.json` so repository agents get the same guidance ([#888](https://github.com/lushly-dev/afd/issues/888)). The profile's preamble is their text, bundled at build time into the kernel's copilot chunk; a test fails over 24 KiB.
- **What the agent sees of a draft:** its files, check report, log and the preview's answers, all content from the artifact (3.7), with 3.7's exemption for its own loop; never the person's screen.

## 9. `app-check` in the shell

`app-check` runs phase 1's `checkApp(files)` (`packages/cli/src/check.ts:215`), which needs no Node built-in. Its `validateCommandSurface` joins `@lushly-dev/afd-testing`'s existing `./browser` entry in step 5, which phase 1 left for "Phase 7's shell command" (phase 1's specification, line 2617), with its parity note for the other languages. For an artifact it adds:

| Rule | Refusal or warning |
| --- | --- |
| The manifest is version 5 with `runtime = "worker"` | `APP_RUNTIME_REFUSED` |
| Imports only relative and `@lushly-dev/loam-sdk/remote` | `APP_IMPORT_REFUSED` |
| A view's code uses no DOM global (`document`, `window`, `customElements`) | `APP_DOM_REFUSED` |
| Every tag, attribute and event the code names literally is on the allow-list | `APP_KIT_UNKNOWN`, a warning (a computed name is checked at run time) |
| No `eval`, `new Function`, `import(` | `APP_EVAL_REFUSED` |
| Grants only `store`, `clock`, `random`, `projects`, `documents`, `settings` and `events`; never `calls`, `http`, `secrets` or `collaboration` | `APP_GRANT_REFUSED` |
| Only the keys of `ARTIFACT_MANIFEST_KEYS`: no `[[agents]]`, `contexts[]`, `skills[]`, `pipelines`, `tool_meta` or `examples[]`, whose prose would reach a copilot (3.7); identifiers to phase 5's rule, at most 32 `enum` values per property | `APP_MANIFEST_KEY_REFUSED` |
| The bundles link | `APP_BUNDLE_FAILED` |
| No command's name, without its domain, is a shell command's (`SHELL_COMMAND_NAMES`), since a view's `client.call` reaches the app's own only by the names its manifest declares (4.7) | `APP_COMMAND_CONFLICT` |

**Order.** `app-check` links first (5.3), then calls `checkApp` on the draft's files with the two bundles added at `dist/view.js` and `dist/handlers.js`, so its built-file rules (`file-rules.ts:274-303`, `ENTRY_NOT_BUILT`) see them. For a version 5 worker app, `checkApp` requires those `.js` entries and skips its HTML external-reference rule, which the import rule above replaces; step 3 makes that change, and `loam app check` applies the same rules after `vite build`.

`AppCheckReportV1` (new) is the existing `AppCheckReport` (`ok`, `refusals`, `warnings`, `exposure`, `kind`, `manifest`, `trust`, `check.ts:120-131`) plus `bundles: { view?: number; handlers?: number }`, their sizes. A pass stores both bundles with the revision; `app-publish` copies them and the report's `manifest` into the version. `app-check` of a 2 MiB draft finishes within 2 s (P7-A5), measured uninstrumented: CI holds it in `loam.yml`'s step "P7-A5's timing, uninstrumented" (`kernel/scripts/p7-a5-timing.mjs`, which fails unless that one test ran), where the Linux runner took 0.83 s at the fastest of three (924, 934 and 832 ms, [run 47755401871](https://github.com/lushly-dev/afd/actions/runs/47755401871)), so the bound is the spec's 2 s; under the suite's coverage the test holds only a 30 s backstop (the owner's decision of 2026-12-06, [#4501](https://github.com/lushly-dev/afd/issues/4501)). The 2 s is asserted where `CI=true`; elsewhere the three runs are recorded with the fastest's distance from 2 s and held to 8 s, which still catches a hang, since an idle developer's i7-4930K took 2,224, 2,054 and 2,011 ms where four `loam.yml` runs on the runner (one merge group and three pull requests) took 803 to 1,122 ms ([#4570](https://github.com/lushly-dev/afd/issues/4570)).

**As built by step 5** ([#4458](https://github.com/lushly-dev/afd/issues/4458)). The host injects the check (D213): `KernelOptions.appCheck` loads an `AppCheckPortV1` (`checkApp` and `parseManifestToml` from `@lushly-dev/loam-cli/check`, and `validateCommandSurface`'s findings), so the kernel has no edge to the CLI; with none, `app-check` answers `APP_CHECK_UNAVAILABLE`. The artifact's refusals come first in the report, then `checkApp`'s; a module both bundles import is read once, as a view's, and each manifest finding names the line of its table and key. The rules read each module's syntax tree, resolving each name in its own scope: `APP_DOM_REFUSED` and `APP_EVAL_REFUSED` are a reference to the global that no binding in scope shadows, or a member of `globalThis` or `self` written out, with the further refusals of the [follow-up](#follow-ups) on section 9's rules; they check what the code says, and the worker's policy (no `'unsafe-eval'`) and its lack of a DOM remain the boundary. `APP_KIT_UNKNOWN` reads `h()`'s literal tag and attribute names, under any local name for the SDK's `h` and through the draft's own re-exports, `setAttribute` and `removeAttribute`, `on(event, listener)`, and `call(method)` with one argument on anything but the SDK's `client`. `APP_MANIFEST_KEY_REFUSED` holds `ARTIFACT_MANIFEST_KEYS` with each table's keys (a resource's `uri`, `path` and `title`; a grant's `name`, `reason` and `required`; `expose`'s five surfaces), and applies the identifier rule to property names and to `enum` and `const` strings through the schema's subschemas, to 32 levels, reading each schema as `checkApp` resolved it, a schema kept in a file included. The linker (`link.ts`) runs each module once, after those it imports, in one classic script, the SDK's remote entry first; what it refuses as `APP_BUNDLE_FAILED` is in the [follow-ups](#follow-ups), with a name imported that its module does not export.

## 10. The publish lifecycle (D196; milestone B decided here, exact by amendment)

- **To self** (milestone A): `app-publish` makes a version the owner alone runs, installed for them by that command. **As built by step 8:** the install is an `app_artifact_install` row (workspace, artifact, person, version), which a later version of the same artifact replaces, keeping its data, since the store namespace is (artifact, person, `installed`), not the version's. The apps runtime loads it as a worker app of source `artifact` at once and at each boot for the shell's person, its commands described by the shell's line and the input schemas a copilot reads held to structural keywords (3.7). `app-artifact-delete` uninstalls the owner's copy and deletes the row, and `purgePersonStore` deletes a person's rows (D220). Each call of an installed command is refused unless its person is the one it is installed for (`APP_NOT_OWNER`) and its install row still names that version (`APP_VERSION_NOT_FOUND`, when another window deleted it or installed another). `app-publish` asks the apps runtime for every refusal its install would give before it writes anything, the manifest's `plugin.id` and `plugin.domains` being the artifact's id (5.3, `APP_INSTANCE_CONFLICT`) among them, and a pass that recorded no remote entry's version is checked again (`APP_CHECK_FAILED`). With no one signed in, a local workspace's installs are the `local` person's. The input schema a copilot reads for an installed command keeps an allow-list of structural keywords (types, properties and items, bounds, `required`, `format` from a fixed list, a local `$ref`), and of `enum` and `const` only values without prose, so a `default`, a `pattern` or an unknown keyword never reaches it (3.7); the manifest's own schema still validates each call, so the handler reads the input its author described. With no one signed in to an identity provider's shell, no installs load until someone is. A later version takes an open app's place with the app still open.
- **To the team** (milestone B): **`app-publish-team { artifact, version }` is a human command** (`HUMAN_COMMANDS`): the person marks an existing self version for the team, which makes it `pending` and notifies the workspace's owners (phase 3's owners and admins, D96). **`app-publish-approve` and `app-publish-decline` are owner commands** (`OWNER_COMMANDS`). No agent can raise or answer any of the three (phase 5's 6.1). The approval view shows the changelog, the manifest's commands and grants, the check report, the bundles' sizes and the digest, and a diff of the files against the last approved version.
- **Install** (milestone B): `app-install { artifact, version? }` and `app-uninstall`, **human commands**. Install runs `app-check` again on the version's files (D49's "validated by `app-check` on install") and refuses a version whose check now fails, with `APP_INSTALL_CHECK_FAILED`; it shows the installer the grants and their reasons before it completes. The installed app is a worker app (source `artifact`) in the person's app list, marked "Built in this workspace by <author>", which no deployment app shows; its id cannot equal a deployment app's (5.3).
- **Revoke** (milestone B): `app-revoke { artifact, version? }`, an owner command. Every running copy's view and handler workers are stopped at once, in-flight calls end with `APP_VERSION_REVOKED`, its automations are disabled, and its commands leave every copilot's tool list; an installed person is offered the newest approved version that is not revoked.
- **Where:** team publication needs more than one person, so it is the hosted lane's; on the desktop and in a single-person browser workspace, `app-publish-team` answers `APP_TEAM_UNAVAILABLE` ([Q3](#q3-team-publication-hosted-only)).
- **Signing** waits (D58, W29): the digest of 5.1, which covers the files and both bundles, and the owner's approval of that digest are the integrity record.

## 11. Export, import and promotion (D197)

### 11.1 Export

`app-export` returns the version's files (or the draft's, when no version is named) as a package directory: the draft's files, plus `package.json` (`"name": "@workspace/<instance>"`, `"type": "module"`, the SDK as a peer dependency) and a `vite.config.js` whose entries are written from the files present: `src/handlers.js` always, and `src/view.js` only when the app has a view, built into `dist/handlers.js` and `dist/view.js` as classic IIFE bundles. A headless app's export has no view entry; P7-A8 runs a headless export and one with a view. The builder offers it as a `.zip` download, written in the page.

**"The repository workflow accepts it"** means: after `vite build`, `loam app check` passes in it, and `loam app pack` writes an `app-manifest.json` equal to the version's `manifest`. Both accept manifest version 5's `runtime = "worker"` from step 3. A deployment may list the package; it then runs as a worker app (3.1). P7-A8 runs that round trip.

### 11.2 Import

`app-import { files }` makes a new artifact from such a package's files: the manifest, `src/`, `README.md` and `tests/`, within 5.3's limits; anything else (`dist/`, `package.json`, `vite.config.js`) is ignored. **Import always makes a new artifact and never updates one.** When the package's plugin id is taken (its own original still exists, say), the shell derives a free id as `app-create` does, rewrites `plugin.id`, `plugin.domains` and each command name's domain prefix in the manifest, and returns the mapping as `renamed: { from, to }`; the source files are kept as they are, since a worker app names its own commands without their domain (4.7). P7-A8 imports an export with its original present, and a package that is not a version 5 worker app is refused with `APP_IMPORT_INVALID`. This is D47's "a repository app can be edited in the builder through the same commands", for worker apps. Frame and native apps are trusted code chosen by the deployer and are edited in their repository (section 18).

#### As built by step 10

[#4583](https://github.com/lushly-dev/afd/issues/4583), in `kernel/src/builder/export.ts`, in the builder's chunk with step 4's commands.

- **Export** is the owner's, as `app-draft-read` is; a version's files are read from `app_artifact_version`, and a version that is not there is `APP_VERSION_NOT_FOUND`. `package.json` holds `name`, `private`, `"type": "module"`, `scripts.build` (`vite build`), the SDK as a peer at `*` (the protocol a bundle speaks is its remote entry's, which the bundle carries) and Vite `^8.3.0` as a development dependency. `vite.config.js` imports nothing and builds with Vite's app builder (`builder: {}`): the handlers as its `client` environment and the view as a second one, each one entry (`src/handlers.js` to `handlers.js`, `src/view.js` to `view.js`, the names written as they are) with `format: 'iife'` into `dist/`, since Vite and Rolldown refuse an IIFE build with two entries; so one `vite build` writes both bundles. A draft file at `package.json` or `vite.config.js` gives way to the package's own. The result is journaled with each file as its digest (D215) and taints the session by its artifact (3.7).
- **Import** keeps `loam-app.toml`, `README.md` and the files under `src/` and `tests/`, each held to 5.3's rules: a bad path or a NUL byte is `APP_IMPORT_INVALID`, a size `APP_ARTIFACT_LIMIT` (the renamed manifest held to it again), and an input over `inputBytes` `APP_INPUT_TOO_LARGE`, naming `app-import-chunk`. The manifest is read with the host's check (D213's `parseManifestToml`), so a shell given none answers `APP_CHECK_UNAVAILABLE`; it must be D221's worker app, with a `plugin.id` that matches `INSTANCE_ID_PATTERN`. The title is the input's, else `plugin.title`. **The rename also rewrites each resource's `ui://<id>/` prefix**, which the manifest's resource rule ties to the plugin id (`manifest/src/loam-rules.ts`), so a renamed import passes `app-check`. A string is renamed by where it is: `plugin.id`, and each string of `plugin.domains`; any `name` or `command`, which are the app's commands, skills and the commands its surfaces name, but never under `[[grants]]` or `[[calls]]`, whose names are the host's or another app's; and any `uri`, `resource` or `resourceUri`; when it is the old id, begins `<id>-` or begins `ui://<id>/`. The text is rewritten by the table each line is in, a multi-line array's lines included and a multi-line string's left as written, and must parse to the original with exactly that rule applied, `__proto__` keys counted, or the import is `APP_IMPORT_INVALID`, never half renamed. A refusal quotes nothing the package wrote but its `plugin.id`, held to `INSTANCE_ID_PATTERN`, since it has no artifact to taint: a parse error gives its line and column, a refused file its place among those sent (`details.file`), and a renamed manifest over a limit names `loam-app.toml`. A comment is never read, and an inline table's keys are read under the key before its brace. The result's `artifact` is the record without its files, as `app-artifact-get` shows it, since a package's files do not belong in a result again; it taints by the new artifact, whose title the package gave. An agent's `app-import` is checked before it asks, so a package it would refuse, or one over `inputBytes`, is refused before the person is asked.
- **Chunks** (D215): an `importId` is `^[A-Za-z0-9_-]{1,64}$` and its person's own; parts run from `seq` 1 in order, a gap or a repeat being `APP_IMPORT_OUT_OF_ORDER` with `expected` in `details`, and a later part of no live import `APP_IMPORT_NOT_FOUND`. Each part is within `inputBytes`; a file is sent once; only the kept files are held, in the table `app_artifact_import`, together within 5.3's limits; a person holds at most four unfinished imports (`APP_ARTIFACT_LIMIT` with `limit: 'imports'`). The hour runs from the first part, by the call's time, and the next part or finish drops what expired, a refused one too, except a part refused for its size before it reads them. `app-import-finish` makes the artifact as `app-import` does and drops the parts in the same batch; a finish refused for its package drops them too, so the name can start again from `seq` 1, and one refused because the check could not load keeps them for a retry. A person's held parts go with them (D220). An oversized `app-import` or part is journaled with an empty input, as a replay matches it; a replay given the recording kernel's check (`replayKernel`'s `appCheck`) runs imports again, and compares an export's files by digest.

### 11.3 Promotion

**Promotion to native or to a frame view is not a command.** D47 makes it a review step and D63 lets no command write a deployment entry. Promotion is: export; review in a repository, where the author rewrites the view against the DOM if wanted and sets `runtime = "frame"`; then the deployer adds it to the deployment, or the desktop's owner installs it through the trusted host. The builder's "Promote" action opens export with that checklist. Nothing in the shell turns a worker app into a frame or native app.

## 12. The usage view

`app-usage-get { instance, since? }` reads the journal and returns `{ since; rows: Array<{ command; surface: 'palette' | 'copilot' | 'mcp' | 'apps' | 'console' | 'view'; calls; failures }> }` (D48's palette, copilot, MCP, other apps and a view). **Only the caller's own calls are counted** in phase 7; a team-wide view is milestone B's amendment to decide.

`KernelInterface` (`kernel.ts:91-93`) chooses the registry a call runs on, so it is not extended. The journal entry gains an optional `surface?: 'console' | 'view'`, set by the console's form submission and by the view broker on calls that still run on their existing registries; `app-usage-get` reports `surface` when present and otherwise maps the registry (`palette`, `agent` as `copilot`, `apps`, `mcp`). Old entries count under their registry. The builder and each app's settings page show the table, newest window first. Any app's instance may be asked, not only an artifact's.

**As built by step 8:** `surface` is a journaled context field (`dev.loam/surface`). The console's form sets it through `CallOptions.surface: 'console'`, which `call` alone reads, so no app's call can claim it; the port sets `view` on a view frame's calls. A call counts when its entry names the instance, has no `parent` (a handler's nested call is the app's own), is the caller's (a human's id, or the person an agent acted for) and has the scope the question is asked in (D218). A workspace-only app's calls all run at the workspace, so they are counted from any of its projects; a project app's only in the scope asked, and the middleware checks that scope as it does a project's other reads (`AT_CALL_SCOPE`), so a project the person may no longer enter answers as a missing one. The shell's own commands, which a call journals with the instance it acts on (`app-instance-refresh`), are none of the app's. A call with no person is the `local` person's, as the kernel keys it. A call refused by its input schema is not journaled, so it is not counted. It reads the whole journal on each call. The table's pages are not built by step 8.

## 13. Milestone C (decided here, exact by amendment)

### 13.1 The document type kit

D49: "a document type kit with a text editor and a form or table editor so a collaborative document needs no editor code." An app declares a document type in its manifest with `editor = "text"` or `editor = "table"` and, for a table, a JSON Schema of a row. The shell's own editors draw it, natively, on phase 2's documents registry (`kernel/src/documents/document-types.ts`): `text` on the editor `apps/notes` uses, `table` on `violet-data-grid`. No author code draws a declared document, so a worker app can declare one with no renderer change. The exact manifest keys, schema limits and the editors' commands are the amendment's.

### 13.2 Triggers and actions

`ui.automations` is served from this milestone. An automation is `{ trigger: { event: <app event pattern> } | { schedule: <cron, minute resolution> }; action: { command; inputMapping } }`, composed in the shell's automations surface from an app's declared events and commands (architecture, "Automations surface"). Each run is a run record (D42) under the autonomy policy of the person who made the automation, as an agent caller named `automation:<id>`, never more than that person may do. An event from a worker app taints the run as 3.7 says. **`event-ack`** (D171's per-app durable cursor) arrives here, since automations are its first consumer. The exact shapes are the amendment's.

### 13.3 Affordance tests

`@lushly-dev/loam-testing` gains `gradeAffordance({ manifest, prompts, model })`: for each prompt, a model is shown the app's commands exactly as the copilot would show them: for a deployment app their descriptions, contexts and skills, and for an artifact only its names, the shell's lines and its structural schemas (3.7), so a builder's app is graded on clear names and asked which command and input it would call; the grade is the share it picks correctly, with each miss listed. In CI it runs against phase 5's test provider with scripted answers, so it is deterministic; with a real model it is an operator step, like [#3585](https://github.com/lushly-dev/afd/issues/3585). `app-check` reports a draft's grade when the draft ships prompts in `tests/affordance.json`. The amendment fixes the prompt file's schema and the grade's threshold.

## 14. Budgets

### 14.1 First paint

Unchanged: the builder section is a late chunk, and the renderer loads from the sandbox origin when a worker app opens. `budget.mjs` asserts first paint holds no `builder` chunk, as it does for the other stage-B chunks.

### 14.2 New rows

| Row | Measures | Ceiling |
| --- | --- | --- |
| `rendererBootstrapMinified` | `dist/sandbox/renderer/bootstrap.js` | 8,000 (prototype 4,036) |
| `rendererKitGzip` | `dist/sandbox/renderer/kit.js`, gzip | 36,000 (prototype 33,310) |
| `builderMinified` | The builder section's chunks | Set by step 7 from its measure, by the ceiling amendment rule (D115) |

### 14.3 Time

A worker view's first tree applied within 300 ms of the start message on the CI runner (P7-A2); `app-check` of a 2 MiB draft within 2 s (P7-A5).

### 14.4 Amended 2026-12-05: the renderer bootstrap's ceiling

`rendererBootstrapMinified` is **17,000**, not 14.2's 8,000. Step 2's built `bootstrap.js` measured 16,231 bytes minified (5,277 gzip), and 16,942 (5,601 gzip) with its review's fixes. 14.2's figure came from the prototype's 4,036, which predates D202: the generated allow-list with its closed attribute value types is about 8,400 of those bytes, and D203's ordered batches and chunked resync, 4.6's host context and 4.1's rate and refusal limits are most of the rest. `rendererKitGzip` stays at 36,000 (measured 33,526). Approved by the coordinator on 2026-12-05 ([#4314](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7453901264)); the entry is in `web/scripts/ceiling-amendments.mjs`.

### 14.5 Amended 2026-12-06: step 6's ceilings

Step 6's worker apps and previews (#4502) raise six rows by their measurements on `939bf5d58`, after its code had moved into its own chunks: the preview's runtime and seams load with the builder's `artifacts` chunk and a worker app's view and handler worker with a chunk of their own.

| Row | From | To | Measured | What grew |
| --- | --- | --- | --- | --- |
| `jsMinified` | 366,500 | **366,600** | 366,503 | First paint's share of the copy routing and the worker app's dynamic imports |
| `jsGzip` | 109,900 | **109,950** | 109,904 | The same, gzip |
| `kernelMinified` | 178,300 | **178,400** | 178,325 | `execute`'s route to the preview registry by `CallOptions.copy` |
| `lateCopilotMinified` | 132,400 | **132,500** | 132,445 | The copilot's gate asking at the preview's `ceilingOf` (3.7) |
| `lateSettingsMinified` | 150,000 | **150,100** | 150,018 | A confirmation's record with its grants and commands (3.7, section 6) |
| `viewMinified` | 30,100 | **30,900** | 30,797 | The view frame's start of a worker view and the handler worker's port |

A new row, `workerMinified`, measures the chrome's `worker` chunk, which the `view` chunk loads only for a worker app: **4,400**, measured 4,181. The kernel's `worker` chunk (21,425), which `apps` imports statically, is counted in `appsMinified` (506,431 of 523,000). Approved by the coordinator on 2026-12-06 ([#4314](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851)); the entries are in `web/scripts/ceiling-amendments.mjs`.

### 14.6 Amended 2026-12-06: step 6's review fixes

Step 6's review fixes (#4502) put five rows over the ceilings of [14.5](#145-amended-2026-12-06-step-6s-ceilings) and before it, by their measurements on the fixed tree; each is raised to its measurement plus about 100 bytes.

| Row | From | To | Measured | What grew |
| --- | --- | --- | --- | --- |
| `lateMinified` | 199,800 | **199,950** | 199,850 | The copilot's mutation and definition lookups reaching a preview's commands |
| `lateSettingsMinified` | 150,100 | **150,200** | 150,129 | An agent's read of a confirmation showing its grants' and commands' names alone |
| `accountMinified` | 53,500 | **53,600** | 53,510 | The account's app tab giving a worker view its surface's broker |
| `surfacesMinified` | 105,300 | **105,400** | 105,311 | An app's surface giving a worker view its surface's broker |
| `viewMinified` | 30,900 | **31,050** | 30,991 | The view frame's `worker` option, a worker view's focus and its whole message to the broker |

The kernel's `worker` chunk keeps no row of its own: `appsMinified` counts it (507,518 of 523,000). Approved by the coordinator on 2026-12-06 ([#4314](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7475461499), after [14.5's](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7472213851)); the entries are in `web/scripts/ceiling-amendments.mjs`.

### 14.7 Amended 2026-12-07: step 7's ceilings

Step 7's builder section (#4563) sets 14.2's `builderMinified` at its measurement plus about 2%, and puts two rows over their ceilings by its measurements, each raised to its measurement plus about 100 bytes.

| Row | From | To | Measured | What grew |
| --- | --- | --- | --- | --- |
| `builderMinified` | (new) | **20,800** | 20,398 | The chrome's `builder` chunk: the section, its stage and its words, with the shell's `actionButton` styles from their own chunk. It imports the console and the view frame dynamically, so neither is counted twice, and `app-check`'s `check` chunk and port are not counted (the [follow-up](#follow-ups) on 14.2's row stays open) |
| `kernelMinified` | 178,400 | **178,500** | 178,413 | The kernel's `previewView` and `previewEnd`, which the stage reaches the preview through, and `section-open`'s `builder` |
| `lateMinified` | 199,950 | **200,100** | 200,034 | The late parts' `previewView` and `previewEnd`, the builder's own closures |

Approved by the coordinator's standing approval for raises under 200 bytes and new chunk rows at their measurement plus about 2% ([#4314](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919)); the entries are in `web/scripts/ceiling-amendments.mjs`.

### 14.8 Amended 2026-12-07: step 8's ceilings

Step 8's versions, publish to self and usage (#4564) put four rows over their ceilings by less than 200 bytes each, measured on the step's tree folded onto step 7 (`main` at `89d17a3`), so each starts from the ceiling `main` holds after step 7 (14.7 for the kernel and `late`); each is raised to its measurement plus about 100 bytes under the coordinator's standing approval. The commands themselves load with the builder's `artifacts` chunk.

| Row | From | To | Measured | What grew |
| --- | --- | --- | --- | --- |
| `jsMinified` | 366,600 | **366,815** | 366,713 | First paint's share of the `surface` field and the step's four shell command names |
| `jsGzip` | 109,950 | **110,070** | 109,966 | The same, gzipped |
| `kernelMinified` | 178,500 | **178,755** | 178,655 | The journaled `surface` context field, `CallOptions.surface` on `call`, and the four names |
| `lateMinified` | 200,100 | **200,330** | 200,228 | The installed versions loaded with the apps for the shell's person, the autonomy settle after `app-publish`, and `app-usage-get` checked at the call's scope |

Approved by the coordinator ([#4314](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7480641919)); the entries are in `web/scripts/ceiling-amendments.mjs`.

## 15. Accessibility

The renderer adds no element of its own between the frame and the kit: every element a worker view draws is a kit element or a plain tag with its ARIA attributes, so phase 0's axe checks apply inside the frame. Scoped ids (4.2) keep `aria-labelledby`, `aria-describedby` and `<label for>` working. P7-A2 runs axe on the renderer frame with the full kit form of 0.5. Refused attributes are never silently replaced; an author who needs a label passes `aria-label`, which the allow-list keeps.

## 16. Failure modes and error codes

| Code | When | Suggestion |
| --- | --- | --- |
| `APP_ARTIFACT_NOT_FOUND` | No artifact with that id visible to the caller | List artifacts with `app-artifact-list` |
| `APP_VERSION_NOT_FOUND` | No such version of the artifact | List versions with `app-version-list` |
| `APP_INSTANCE_NOT_FOUND` | `app-usage-get` names no app the caller can see | List apps with `app-list` |
| `APP_REVISION_CONFLICT` | `app-draft-write`'s `expectedRevision`, or `app-preview`'s or `app-publish`'s `revision`, is not the draft's current one | For a write: read the draft again with `app-draft-read` and reapply the change. For a preview or publish: read it with `app-draft-read`, run `app-check` on the current revision, and name that revision |
| `APP_ARTIFACT_LIMIT` | A limit of 5.3 | Names the limit and its value; for files, remove some with `app-draft-write`; for versions, all 20 are installed team versions, so an owner revokes one (`app-revoke`) |
| `APP_INPUT_TOO_LARGE` | Encoded command input exceeds `loam.limits.inputBytes` (D215, `app-draft-write`); or `app-version-restore`'s undo, the draft's changed files, would (step 8) | Split the write into smaller `app-draft-write` calls (one file per call, each at most 224 KiB); for a restore, publish the draft first or bring it closer to the version |
| `APP_ARTIFACT_INSTALLED` | `app-artifact-delete` while a team version is approved and not revoked | Ask an owner to revoke it with `app-revoke` |
| `APP_CHECK_FAILED` | Preview or publish before a passing check | Run `app-check` and fix its refusals |
| `APP_NOT_OWNER` | A write to someone else's draft | Ask its owner, or create your own |
| `APP_INSTANCE_CONFLICT` | The artifact's id or domain equals a loaded app's, or another artifact's open preview's | Rename the artifact in the builder |
| `APP_COMMAND_CONFLICT` | `app-check`: an artifact's command whose name without its domain is a shell command's (section 9, 4.7); phase 1's code, which refuses a loaded app's command the shell holds | Rename the command so that, without its domain, it is not a shell command's name |
| `APP_RUNTIME_REFUSED` | An artifact whose manifest is not a version 5 worker app | Set `runtime = "worker"` in `[view]` |
| `APP_IMPORT_INVALID` | `app-import` of files that are not a version 5 worker app | Export the app from a builder, or make it a worker app |
| `APP_IMPORT_NOT_FOUND` | `app-import-chunk` after part 1, or `app-import-finish`, names no unfinished import of the caller's: never started, finished, or expired after its hour (D215; step 10) | Start the import again with `app-import-chunk` at `seq` 1 |
| `APP_IMPORT_OUT_OF_ORDER` | An `app-import-chunk` whose `seq` is not the next part, with `expected` in `details` (D215; step 10) | Send the part `details.expected` names next |
| `APP_WORKER_UNAVAILABLE` | The engine cannot start the renderer frame's worker | Use another browser or the desktop |
| `APP_TEAM_UNAVAILABLE` | Team publication outside the hosted lane | Publish to yourself, or use the hosted workspace |
| `APP_VERSION_REVOKED` | A revoked version is opened, called or installed | Install the newest approved version |
| `APP_PREVIEW_UNCONFIRMED` | An unconfirmed preview calls anything outside 3.7's allow-list | Confirm the preview on the stage |
| `APP_PREVIEW_GRANT_REFUSED` | A preview calls a document, project or event command, or writes a setting (`setting-set`, `setting-reset`), whatever its grants (D214) | Publish the draft to yourself with `app-publish` to run it on your data |
| `APP_MANIFEST_KEY_REFUSED` | An artifact's manifest holds a key outside `ARTIFACT_MANIFEST_KEYS`, or a name or `enum` past 3.7's limits | Remove it; describe commands in the README for people |
| `APP_INSTALL_CHECK_FAILED` | `app-install` of a version whose fresh `app-check` fails (milestone B) | Ask its author to publish a fixed version |
| `APP_KIT_UNKNOWN` | A warning, not an error: the code names a tag, attribute or event off the allow-list | `app-kit-list` lists what a worker view may use |
| `APP_IMPORT_REFUSED`, `APP_DOM_REFUSED`, `APP_EVAL_REFUSED`, `APP_GRANT_REFUSED`, `APP_BUNDLE_FAILED` | Section 9 | Each names the file, line and rule |
| `APP_CHECK_UNAVAILABLE` | The host gave `app-check` no check (D213), or its chunk failed to load (retryable) | Reload the shell and run `app-check` again |

The renderer's refusals (4.5) go to the worker, not to a `CommandResult`.

## 17. Security

| # | Threat | From | Mitigation | Test |
| --- | --- | --- | --- | --- |
| T1 | A draft sends the person's data to its author or anyone over the network | The draft's code, written by an agent a prompt can steer | Its code runs only in workers (3.3, 3.4), which have no peer connection and no network under `connect-src 'none'` (0.2, 0.3) | P7-A3 |
| T2 | The draft escapes through the renderer | Crafted operations | The allow-list (4.2) with `Map` lookups; only `value` and `checked` as properties; no loading tags or URL attributes; `img-src data:` behind it | P7-A2, P7-A3 |
| T3 | The renderer frame is made to open a peer connection or hand one over | A message to the frame | The frame acts only on its parent's two kinds of message; the bootstrap holds no WebRTC name (3.5) | P7-A3 |
| T4 | A worker app reaches another app's data or the shell's | The app port | Phase 1's broker under the app's grants; `calls`, `http`, `secrets` refused for artifacts (section 9); opaque origin, no shared storage | P7-A4 |
| T5 | The builder agent widens its own access | The agent | Its tools are `BUILDER_TOOLS`; `app-publish-team`, install, approve and revoke are human or owner commands it cannot raise (section 10); a preview's new grants are shown to the person first (3.7) | P7-A6, P7-B2 |
| T6 | A team member's app reaches colleagues unreviewed | A member | Team versions need an owner's approval of that exact digest, which covers the bundles that run | P7-B1 |
| T7 | A bad version keeps running after it is found | An approved version | `app-revoke` stops every running copy, its calls and its automations | P7-B4 |
| T8 | A deployer-chosen view is mistaken for an artifact, or the reverse | The deployment or the store | The app record's `source` decides (3.1); an artifact that collides with a loaded app is refused | P7-A4 |
| T9 | A worker floods the renderer, its log or the journal | The draft's code | 4.5's limits; the broker's log limits (3.3); refusals are counted, not journaled | P7-A2, P7-A4 |
| T10 | A draft or an installed app steers the copilot, now or in a later session, directly or through another app | Its files, report, answers, notices, selection, events, log, records it writes and apps that received them | Each artifact is a `whole` taint source, read by any session (3.7) | P7-A6 |
| T11 | The author reads installers' data, or a new artifact inherits an old one's | The `store` grant | Namespaces per artifact id and person; ids never reused; deleted with the artifact (3.7) | P7-A4 |
| T12 | The agent, steered, rewrites a draft that holds the person's data and runs it | The builder agent | The loop's exemption holds only for drafts with `store`, `clock` and `random`; `app-preview` asks on new grants or commands, and on changed code under any other grant (3.7) | P7-A6 |
| T13 | A worker pulls focus to capture typing, or asks for autofill | The draft's code | `focus` only while the frame has focus (4.4); no `autocomplete`, limited `type` (4.2) | P7-A2 |

**What stays as accepted.** An artifact's names (commands, properties, `enum` values) reach every copilot that lists it, untainted; held to identifiers of 64 characters and 32 values, they are a narrow channel, which P7-A6 measures with a steering-by-names case. 3.7's exemption trusts that an unconfirmed preview of a draft granted only `store`, `clock` and `random` reaches nothing but its preview's store, with its person-facing calls refused; P7-A4 tests it. Shell reads are not lowered by taint (phase 5's 5.3), so a steered builder agent can read the person's documents and write them into the person's own draft at `act`; they leave it only by export, a download the person makes, or by `app-publish`, which asks and shows the diff. A worker app's grants are its channels. With `documents`, `projects` or `events`, an installed app can write what it read into a document, project or event its author can also read, with the installer's own permissions; no network rule stops that. Phase 7 shows those grants and their reasons at preview and install (3.7, section 10), and milestone B's amendment decides whether a team install may hold the write half of them. A deployer-chosen view in a frame still reaches WebRTC (D185). In an engine that honours `webrtc 'block'` (E2's tripwire), D189 lets an outside view run in a frame under that directive instead; this specification does not take that option in phase 7, and a follow-up revisits it when the tripwire fires.

## 18. Out of scope, and the seams reserved

| Not in phase 7 | Seam |
| --- | --- |
| A code editor for people | The read-only file view (7.1); `app-draft-write` and `app-import` are the only write paths |
| Editing a frame or native repository app in the builder | 11.2 imports worker apps only; a frame app becomes importable when its author makes it a worker app |
| Canvas, raw DOM, media or links in a worker view | 4.2's allow-list; D189's cost |
| A store shared between the people who installed an app | 3.7's namespaces; a later manifest key, shown in the approval view |
| A2UI from the kit (D43) | The allow-list of 4.2 is the catalog A2UI would name |
| An app store or a cross-workspace registry | None (D49: "with no app store") |
| Worker apps calling other apps (`calls`) | Section 9 refuses it; a later phase may allow it under phase 5's `calls` rules |
| Real-model affordance grading in CI | 13.3: an operator step |
| `webrtc 'block'` as an alternative to the worker | 17, and a follow-up |

## 19. Exit criterion and tests

Every test title starts with its ID. `node scripts/loam-exit-check.mjs --phase 7` reads the reports with `scripts/loam-exit-check.p7.minimums.json`, written by step 18.

| Place | Workflow and job | Step |
| --- | --- | --- |
| Units | `ci.yml`, Loam's packages | Each step's |
| Browsers | `loam.yml`, Chromium suites; `Firefox suites`, `WebKit suites` | 2 onward |
| Desktop | `loam-desktop.yml`, Linux, Windows (scheduled) and macOS (barrier) | 2 onward |
| Hosted | `loam.yml`, the hosted job | 11 onward |

| # | Criterion | Place | Test |
| --- | --- | --- | --- |
| P7-A1 | **Artifacts:** `app-create` (ids, collisions), `app-draft-write` with revisions and conflicts, `app-draft-read`, list, get, delete, limits, undo, the two state fields; delete refused with `APP_ARTIFACT_INSTALLED` while a team version is live, and another person's installed copy and data kept after the author deletes | Units | `kernel/src/builder/*.test.ts` |
| P7-A2 | **The renderer:** each operation; every allow-list refusal, `constructor` and `toString` included; scoped ids; the property operation; events and methods for each of the 11 elements; `focus` refused without frame focus; no `autocomplete`; limits and rate; axe on the full form; first tree within 300 ms; whether any engine offers autofill for a field labelled for a card number or a password | Browsers, all three engines | `renderer/test/*.test.ts` |
| P7-A3 | **The boundary (D189, T1 to T3):** in each engine and webview, the renderer frame's worker, a nested worker and a handler worker have no `RTCPeerConnection`, and every exit of 0.3 is refused over HTTPS with a listener per exit that sees nothing; the bootstrap holds no WebRTC name; the frame ignores any other message; P5-A2's IPC counter with the renderer frame. In the desktop's three webviews through the P5-A2 harness and the macOS barrier test | Browsers; Desktop | `web/test/browser/renderer.test.ts`, `desktop/test/renderer.test.ts`, `desktop/test/macos/barrier.test.ts` |
| P7-A4 | **Worker apps:** an artifact's view and handlers run in workers, never in a frame; its grants are section 9's; its store is per artifact and person and goes with it; an unconfirmed preview of a draft granted only `store`, `clock` and `random` reaches nothing but its preview's store and may call only 3.7's allow-list, its view tab closed; an artifact's manifest holds only `ARTIFACT_MANIFEST_KEYS` and its commands reach a copilot with no author prose; a deployment app's frame view still uses the proxy and a deployment app with `runtime = "worker"` runs in workers; a colliding artifact is refused (D190, T8, T11); an installed copy and a preview of the same artifact run at once with separate handlers and stores; the broker cuts and drops `log` messages past 3.3's limits whatever the SDK does | Browsers | `web/test/browser/apps/worker-app.test.ts` |
| P7-A5 | **`app-check` in the shell:** each rule of section 9, the bundles, parity with `loam app check` on the same files, a 2 MiB draft within 2 s; `app-create`'s starter manifest, with a command, passes `checkApp`; every command key outside 3.7's list is refused | Units | `kernel/src/builder/check.test.ts` |
| P7-A6 | **The builder agent:** every scenario tagged `slice` passes; `BUILDER_TOOLS` is exactly section 8's; specialists still cannot name `app-*`; the profile cannot call a human or owner command; `app-preview` asks on new grants; an artifact's files, report, export, log and answers taint the session; 3.7's exemption keeps the loop at `act` only for the session's stored artifact, ends on any second source, and never holds for a draft with a grant beyond `store`, `clock` and `random`; a catalog read naming an artifact's instance taints an ordinary session; so does a read of a document, project, setting, event or notice the artifact wrote; so does a native app's answer after it received such a record; the baseline is per artifact and person and set only by a confirmation, so a narrow revision between two wide ones does not launder changed code; `[[agents]]` and every key outside `ARTIFACT_MANIFEST_KEYS` are refused; a steering-by-names case records what an artifact's names alone can make a model do; with the test provider, a scripted session creates, writes, checks, previews and publishes to self an app from a description (T5, T10, T12) | Units; Browsers | `kernel/src/copilot/builder.test.ts`, scenario `describe-an-app` |
| P7-A7 | **Publish to self and versions:** numbering, the digest over files and bundles, changelog, restore, immutability; each version keeps its files, and restore and export of an old version read them after the draft has changed; `app-preview` and `app-publish` named with a revision another session has since written are refused with `APP_REVISION_CONFLICT`, so a confirmation is for the snapshot shown | Units | `kernel/src/builder/versions.test.ts` |
| P7-A8 | **Export and import:** the exported package builds, passes `loam app check`, and `loam app pack`'s manifest equals the version's; `app-import` of it makes an equal draft; anything else is `APP_IMPORT_INVALID`; a headless export builds; an import with its original present makes a renamed artifact | Units | `kernel/src/builder/export-roundtrip.test.ts` and `export.test.ts` (step 10, beside the kernel's other builder tests, which load the CLI from its source: the kernel takes no edge to it, D213), and step 3's `cli/src/worker-app.test.ts` |
| P7-A9 | **Usage:** `app-usage-get` per command per surface, the caller's own calls only, `console` and `view` included | Units | `kernel/src/builder/usage.test.ts` |
| P7-B1 | Team publication needs an owner's approval of the exact digest (T6) | Hosted | By B's amendment |
| P7-B2 | No agent can raise `app-publish-team`, approve, decline, install or revoke (T5) | Units; Hosted | By B's amendment |
| P7-B3 | A second person installs an approved version, after a fresh check, with their own store | Hosted | By B's amendment |
| P7-B4 | Revocation stops every running copy, its calls and automations (T7) | Hosted | By B's amendment |
| P7-C1 to C3 | The document type kit, automations, affordance grading | Units; Browsers | By C's amendment |

The architecture's exit criterion is met by P7-A6 (described, built, checked, run on the console), P7-B1 and P7-B3 (approved, installed by a second person), P7-A8 (exported), and P7-C3 (graded). **What exited stays exited.**

## 20. Implementation plan

Each step is one pull request, merged on green. It updates this status block and STATUS.md before it merges.

| Step | Pull request | Contents | Checks |
| --- | --- | --- | --- |
| 1 | Jobs | `p7-base` and its scripts; the runner reads phase 7's `scenarios/`, each file skipped until its step | The three checks of "Jobs and scenarios" |
| 2 | The renderer | `packages/renderer`: protocol, allow-list generation, bootstrap, kit chunk; `rendererFramePolicy`, `renderer_policy`; budget rows. **Trust review: the boundary** | P7-A2, P7-A3 |
| 3 | The remote SDK entry and manifest version 5 | `@lushly-dev/loam-sdk/remote`, handler workers (3.4); `app-manifest.v5.json`; `checkApp` and `loam app pack` accept `runtime = "worker"` | P7-A3 (units), P7-A8 (pack) |
| 4 | Artifacts | Store tables, record, limits; `app-create`, `app-artifact-list`, `app-artifact-get`, `app-draft-read`, `app-draft-write`, `app-artifact-delete`, `app-kit-list` | P7-A1, P7-A2 (`app-kit-list` equals the renderer's allow-list) |
| 5 | `app-check` in the shell | Section 9, the linker, `validateCommandSurface` in `afd-testing/browser` | P7-A5 |
| 6 | Worker apps and preview | The app record's `source`, `app-preview`, `app-draft-log-list`, store namespaces, taint (3.7). **Trust review** | P7-A4 |
| 7 | The builder section | Section 7 | Specimen fixtures, axe |
| 8 | Versions, publish to self, usage | Sections 5.2, 10 (self) and 12 | P7-A7, P7-A9 |
| 9 | The builder profile and its skills | Section 8, `skills/exports.json` (#888) | P7-A6 |
| 10 | Export and import | Section 11 | P7-A8; **milestone A** |
| 11 to 13 | Milestone B | B's amendment first (B0), then team publication and approval, install, revocation. **Trust review** | P7-B1 to B4 |
| 14 to 17 | Milestone C | C's amendment first (C0), then the document type kit, automations with `event-ack`, affordance grading | P7-C1 to C3 |
| 18 | The exit | The exit check and its minimums | Every row |

Order: 1, then 2 and 4 in parallel; 3 after 2; 5 after 3 and 4; 6 after 5; 7, 8 and 10 after 6; 9 after 7 and 8. B and C after A, in parallel.

## Questions for the owner

Each is about who may run what, or where the phase stops. **Q1 to Q6 were answered 2026-12-05, each as recommended** (option a), with the specification's approval; Q7 to Q9, proposed with the amendments below, were answered 2026-12-05 as recommended, Q7 superseding Q4; the specification is written to those answers.

### Q1. A draft the deployer wrote: may it run in a frame?

**Answered: (a).** Drafts run in a worker.

D189 says a view "whose author is not the deployer" runs in a worker. The store cannot tell who wrote a draft's files, and the builder's files are written by an agent.

- **(a) No: everything from the workspace store runs in a worker, the deployer's drafts too; a frame needs the deployment (recommended).** D190.
  - Tradeoff: a deployer who wants raw DOM in their own app exports it and adds it to the deployment.
  - Cost: none beyond this specification.
- **(b) Yes: a draft whose artifact owner is a workspace owner may run in D185's frame.**
  - Tradeoff: an agent-written draft in an owner's workspace has WebRTC; ownership becomes a trust decision.
  - Cost: a second path through 3.1 and its tests.

### Q2. Language: must drafts be JavaScript?

**Answered: (a).** JavaScript with JSDoc.

- **(a) JavaScript modules with JSDoc types (recommended).** D194. No compiler in the shell.
  - Tradeoff: an exported app is JavaScript; a repository author may convert it.
  - Cost: none.
- **(b) TypeScript limited to erasable syntax, stripped in the shell.**
  - Tradeoff: closer to repository apps.
  - Cost: a type stripper in the builder's chunk (to be measured; the candidates run from tens of kilobytes to megabytes), and no type checking in the shell either way.

### Q3. Team publication: hosted only?

**Answered: (a).** Team publication on the hosted lane only.

- **(a) Yes: `app-publish-team` exists on the hosted lane only (recommended).** A team needs more than one person, which only the hosted lane has (phase 3's hosted criterion).
  - Tradeoff: the desktop's local Loam publishes to self only.
  - Cost: none.
- **(b) The desktop may publish to a team through the collaboration service.**
  - Cost: waits for that service's specification (D46).

### Q4. Approval: may an owner approve their own version?

**Answered: (a).** An owner may approve their own version. **Superseded by Q7 (D208), 2026-12-05:** only a sole owner may.

D47 says "team publication approved by a workspace owner"; phase 3 makes owners and admins Loam owners (D96).

- **(a) Yes, as D47 and D96 read (recommended).** A one-owner workspace would otherwise never publish to its team.
  - Tradeoff: in a one-owner workspace, approval is that owner's second look, not a second person.
  - Cost: none.
- **(b) No: never one's own version.**
  - Cost: one-owner workspaces cannot publish to the team.

### Q5. Scope: do the document type kit and automations gate the exit?

**Answered: (a).** Milestone C gates the exit.

The architecture's goal lists both; its exit criterion names neither.

- **(a) They are milestone C and gate the exit, as the goal reads (recommended).** Phase 8's guides teach them.
  - Cost: phase 7 exits after C.
- **(b) The exit needs A, B and affordance tests; the document type kit and automations follow as their own work.**
  - Tradeoff: phase 7 exits sooner; phase 8's guides wait for them or leave them out.

### Q6. Kit: is the current kit enough for worker views?

**Answered: (a).** The 11 Violet elements plus plain text tags.

- **(a) The 11 Violet elements apps may use today, plus plain text tags; more by SDK minor (recommended).** Measured end to end in 0.5.
  - Tradeoff: no tables, dialogs or date pickers in a draft until each is added.
  - Cost: none now.
- **(b) Add the dialog, menu, tabs and data grid before milestone A.**
  - Cost: each needs its inputs in attribute or JSON form first (0.5), and the kit chunk grows.

### Q7. Approval: must another owner approve where one exists?

**Answered by the owner 2026-12-05: (a),** superseding Q4's answer.

- **(a) Yes: a publisher may approve their own version only as the workspace's sole owner, recorded as `selfApproved` (recommended).** Two people review wherever two owners exist; a one-owner workspace still publishes.
  - Cost: `APP_APPROVER_IS_PUBLISHER` and one field.
- **(b) Keep Q4's answer:** any owner may approve their own.
  - Tradeoff: in a workspace with several owners, an owner's code reaches the team with no second look.

### Q8. Preview: may a preview use the person's real data?

**Answered by the owner 2026-12-05: (a),** accepting D214. It revisits 3.7's preview grants and D199: a preview never reads or writes documents, projects or events, never writes settings and reads only their manifest defaults, and a person tries a draft on real data by publishing to self.

- **(a) No: a preview refuses every use of `documents`, `projects` and `events`, and settings writes; a person publishes to self to use real data (recommended).** Trying a draft reads and changes nothing outside it.
  - Tradeoff: the confirmation before real data moves from the preview to the publish, where the person sees the version's changelog and grants; still one confirmation either way.
  - Cost: a person publishes to self one step earlier to try a draft on real documents.
- **(b) Keep 3.7:** a preview's new grants are asked, then run on the person's data.
  - Tradeoff: a draft the builder is still changing touches real data, and each write invalidates the preview and asks again.

### Q9. Milestone C: the kit's content and schedules

**Answered by the owner 2026-12-05: (a).** They change D79, job 11's wording and 13.2's scope.

- **(a) The shell holds a kit type's content, locally, and job 11 drops "collaborative" until the collaboration service; schedules leave phase 7 (recommended).** Both promises need a service phase 7 does not build.
  - Cost: milestone C delivers single-browser kit documents and event automations only.
- **(b) Keep job 11 and schedules,** and specify the cross-browser content path and a schedule format, time zone and missed-run rule in C0.
  - Cost: C0 grows by the collaboration service's first slice and a scheduler.

## Amendments to the architecture and the decision log

Decided 2026-12-05 with this specification's approval; the architecture and phase 1's section 12 now carry them.

| ID | Decision | Amends |
| --- | --- | --- |
| D190 | Every app whose code comes from the workspace store is a worker app; the app record's `source` decides; deployment apps and those installed through the trusted host keep frames unless their manifest says `runtime = "worker"` (3.1) | D189 (makes its line mechanical) |
| D191 | The renderer is Loam's own protocol (section 4) in a renderer frame under 3.2's policy, `frame-ancestors <shell origin>` included, with the 11 Violet kit elements and plain tags | D62; phase 1's section 12 |
| D192 | A worker app's handlers run in a handler worker, not D61's frame | D61 |
| D193 | The app artifact record, its versions, the two state fields and limits (section 5) | The architecture's "App artifact and lifecycle" |
| D194 | Drafts are JavaScript modules with JSDoc types, linked by the shell; manifest version 5 adds `[view] runtime` (5.3) | The proposal's "TypeScript, HTML and CSS"; D59's profile |
| D195 | The builder agent is the copilot's `builder` profile with `BUILDER_TOOLS` and three skills, not a specialist (section 8) | D47 ("a specialist") |
| D196 | `app-publish-team` and install are human commands, approval and revocation owner commands, on an exact digest of files and bundles; install re-checks; hosted only (section 10) | D47 |
| D197 | Promotion to native or to a frame is export, review and a deployment entry; no command promotes; `app-import` brings worker apps back (section 11) | D47, D63 |
| D198 | Phase 7 has milestones A (steps 1 to 10), B (11 to 13) and C (14 to 17) (section 1) | The architecture's phase 7 row |
| D199 | Each worker app instance from the store is a `whole` taint source; its store is per artifact and person; a preview's new grants are asked (3.7) | Phase 5's 5.3; phase 1's `store` grant |

With this specification's approval, the architecture gained: in its builder row and "Building inside the shell", the worker app, the builder profile and promotion by export (D197), in place of "a reviewed state change" and "until a person promotes them"; in "App artifact and lifecycle", the two state fields; in its command list, `app-import`, `app-kit-list`, `app-draft-read`, `app-draft-log-list`, `app-artifact-*`, `app-version-restore`, and milestone B's `app-publish-team`, `app-publish-approve`, `app-publish-decline`, `app-install`, `app-uninstall` and `app-revoke`; in its glossary, "Worker app", "Renderer frame", and "Builder agent" as a profile; and in "Isolation", the worker app as a boundary beside native, view and mounted. Phase 1's section 12 table gains the same row.

## Amendments D201 to D222 (decided 2026-12-05)

**Decided by the owner 2026-12-05** ([#4332](https://github.com/lushly-dev/afd/pull/4332)), with Q7 to Q9 answered as recommended; the decision log carries D201 to D222. Proposed the same day: A second phase 7 specification, written the same day in parallel and closed when this one became the record ([#4287](https://github.com/lushly-dev/afd/pull/4287)), went through four independent review passes. A comparison of the two found the design points below, which this specification lacks, decides only in outline, or decides in a way that a review of the parallel draft had found unsafe. Each is proposed as a decision, and each row names every section, job, scenario, test and decision it amends. Milestone A's are D201 to D205, D212 to D215, D218 to D222 (sections 2 to 9, 12, 14, 17, 19 and the scenarios); milestone B's, D206 to D211, are B0's; milestone C's, D216 and D217, are C0's, which those amendments were already to decide. **Four change something the owner answered or chose, and are asked:** D208 (Q4, D196) as [Q7](#q7-approval-must-another-owner-approve-where-one-exists), D214 (3.7, D199) as [Q8](#q8-preview-may-a-preview-use-the-persons-real-data) (**answered 2026-12-05: accepted**), and D216 (D79, job 11) with D217's cut of schedules as [Q9](#q9-milestone-c-the-kits-content-and-schedules). D210 (a self version's revoke, beside D196's owner revoke) and D204 (one direct dependency, against section 2) also amend a recorded line, but neither changes what the owner chose, so they are approved with the rest. 

| ID | Amends | Decision | Why | Test |
| --- | --- | --- | --- | --- |
| D201 | 3.3, 3.4, 4.7; P7-A4 | **One port per call and one per surface.** The kernel transfers a `MessageChannel` with each handler call and creates one per surface. A context operation is served only on a live call's port, under that call's scope, grants and `readOnly`. A surface's calls run under the scope and `readOnly` it was created with, as D83 binds a view's. The kernel closes a call port on the call's result, timeout, cancellation, a person or scope change, uninstall or revocation, and a surface port on teardown, a person change, uninstall or revocation (never on a scope change, which D83 leaves to the surface); a later message is refused with `APP_CALL_ENDED` and writes nothing | One port per worker with phase 1's `callId` lets a worker holding several live ids borrow a wider call's context, and a read-only surface's code send calls as a writable one. A port's identity, not a field in a message, is what the trusted end can rely on | P7-A4 gains: late, timed-out and post-person-change writes write nothing; an operation on one call's port runs with that call's scope while a wider call is live; a read-only surface cannot mutate |
| D202 | 4.2 | **Every allow-listed attribute has a closed value type:** an enum, a boolean, a ranged number or a length-bounded string, and never a URL. They are generated into `allow.generated.json` from each element's source | Only the text field's `type` is closed today; `pattern`, `inputmode` and `violet-button`'s `type` take any string up to 4,096 characters, and an element may forward a value to a native control | The renderer's hostile corpus gains out-of-type values; each allowed control is checked inside its component |
| D203 | 4.1, 4.5; P7-A2 | **Batches are ordered, and the SDK never drops one.** Each carries a `seq`. Over 4.5's rate the SDK's runtime holds and concatenates them in order. A resync, after a refused batch or when a concatenation passes 4.5's size, is sent as numbered chunks, each within 4.5's operation limit, applied together when the last arrives. The renderer still refuses an over-rate or malformed batch, since a worker may post to the tree port directly; the ordering promise is the SDK's. **Amended 2026-12-06 (owner):** the wire shape is 4.1's `{ seq, ops, part?, parts? }`, the first `seq` is 1, and a `seq` that skips one is refused with `batch` as a repeat or a fall is (fail closed). **Amended 2026-12-06 (owner, [#4501](https://github.com/lushly-dev/afd/issues/4501)):** a batch's own refusal is always reported, outside 4.5's cap on refusals a second; and a method call waiting when a backlog's resync rebuilds the tree answers `null` and is never sent (4.4; the SDK does the same after a refused batch) | Refusing over-rate batches leaves the screen differing from the worker's tree with no way back; a resync in one batch could itself exceed the 1,000-operation limit and loop | P7-A2: after a 1,000-render burst, a refused batch and a 5,000-node resync, the rendered tree equals the worker's last |
| D204 | 2, 5.3, 14.2; P7-A8 | **The shell's linker names its parser,** Acorn, in the builder's chunk, whose size joins 14.2. This amends section 2's "no new dependency": Acorn becomes a direct dependency of the builder's package, at a version that passes the dependency-age gate. P7-A8 checks that the shell's bundle and the export's Vite build behave the same on the starter and the scenario apps | Linking `import` and `export` needs a parser, unnamed and unbudgeted; two bundlers can disagree | P7-A8 gains the comparison |
| D205 | 4.7 | **The handler contract.** A handler returns a `CommandResult`; a throw answers the kernel's existing `HANDLER_THREW`, and another value `HANDLER_RESULT_INVALID`, with the message and no stack. **Amended 2026-12-06 (owner, [#4501](https://github.com/lushly-dev/afd/issues/4501)):** the result says only that the handler threw (phase 1's 9.7); the thrown text, an error's name and message and never its stack, goes to the app's console and not into the journaled result (4.7). `ctx.now()` and `ctx.random()` are synchronous and read the call's message; `ctx.store`, documents, events and `ctx.client.call` are asynchronous on the call's port (D201) | 4.7 gives `client` "LoamClientV1's shape" and says nothing of results, throws or the clock | A unit per case |
| D206 | 5.3, 10 (B0) | **Hosted team publication sends the files.** `app-publish-team` on the hosted lane calls the server's `app-version-offer { files, changelog }`, a human command (`HUMAN_COMMANDS`) like it, within phase 6's `request_body_bytes` (1 MiB), its content redacted in the journal. 5.3 gains a team limit: a team package's files in their JSON envelope fit 1 MiB, refused above with `APP_TOO_LARGE_FOR_TEAM`; a self version keeps 5.3's 2 MiB. The server re-runs the check, computes the digest, checks the id (D209) and creates the pending version in one transaction, idempotent by digest. `app-version-files` reads a version's files, for members, and for `pending` only its publisher and owners | The server holds no draft, and a 2 MiB package exceeds the transport | P7-B2 gains: re-check, digest, idempotency, a refused oversized offer |
| D207 | 10 (B0); job 10, T7, the `revoke-a-version` scenario | **Revocation's reach.** The revoking kernel stops the version at once and ends its calls in flight with `APP_VERSION_REVOKED`. Other browsers stop new calls within the 60-second refresh of phase 3's 4.3 that phase 6's hosted copy uses, while visible, and at once on focus or reconnect; their running calls finish; an offline browser stops when it reconnects. Job 10's "everywhere at once" becomes this bound | "Stopped at once" everywhere cannot hold under a 60-second snapshot | P7-B4 asserts the bound in a second browser |
| D208 | Q4, D196, 10 (B0) | **Another owner approves where one exists.** A publisher's approval of their own version is refused with `APP_APPROVER_IS_PUBLISHER` unless they are the workspace's only owner; it is then recorded as `selfApproved`, a historical field that a later second owner does not reopen | Changes the owner's Q4 answer and D196's rule: two people review where two owners exist. Asked as Q7 | P7-B2: two owners and a sole owner |
| D209 | 5.3, 10 (B0) | **One id namespace, claimed on the server.** On the hosted lane the server claims an instance id at its first offer (`app-id-claim`), atomically; a later offer of the same id by another person is `APP_ID_TAKEN`, which reveals no private artifact | Instance ids are derived in each browser, so two people can offer the same one | P7-B2: two people racing one new id |
| D210 | 5.1, 5.2, 10 (B0); D196 | **A version's transitions,** as a table: offer, approve, decline, withdraw (`app-publish-withdraw`, by the publisher), revoke. Each is one atomic compare-and-set; anything else is `APP_VERSION_NOT_PENDING` or `APP_VERSION_NOT_REVOCABLE`. A self version's author revokes it with `app-revoke-self`, a human command; `app-revoke` stays the owners' for team versions | Competing decisions have no outcome today, and `publication: 'revoked'` needs every version revoked while a non-owner author cannot call the owners' `app-revoke` | A test of competing approve, decline and revoke |
| D211 | 6, 10 (B0) | **Routing by audience.** Self versions and installs stay in the browser; team records are the server's. An author may reinstall their own self version on every lane. An agent's publish that writes to the server is `HUMAN_REQUIRED` (phase 6's A6) | Which store holds what is unstated, and an uninstalled self version cannot come back today | P7-B1 and P7-B3 cases |
| D212 | 5.3, scenarios | **The full v5 starter manifest,** shaped like tally's with `plugin.description`, which the core schema requires; `TRUST_LINES_V1` gains a worker line | The scenario's TOML omits `description`, so `draft-cannot-leave`'s `ok: true` fails, and a worker app reports a frame app's trust line | The scenarios' fix; a unit for the trust line |
| D213 | 2, 9 | **The check is injected.** The host passes the check into the kernel through a port, and `web` and the desktop load `@lushly-dev/loam-cli/check`; the kernel takes no package edge to the CLI | `kernel/src/builder/check.ts` importing the CLI makes the recorded cycle (cli → theme → kernel, `kernel/scenarios/apps.ts:7-9`) | `pnpm check:boundaries` |
| D214 | 3.7, 7.2; D199; T12, P7-A6; job 3's `draft-cannot-leave` from line 52 | **A preview's grants are narrowed.** A preview refuses every read and write through `documents`, `projects` and `events`, and every settings write (settings read their defaults), with `APP_PREVIEW_GRANT_REFUSED`; its store is its own (3.7). So 3.7's confirmation of a preview's new grants, and the exemption's third condition, no longer arise; 3.7's unconfirmed-preview rules stay as they are (the shell's person-facing calls refused and the view tab closed until the person opens the preview); T12 and P7-A6 test the refusals instead; job 3's step at line 52 becomes "…cannot reach my documents until I publish it to myself". A person publishes to self to use real data | Changes 3.7 and D199: trying a draft should change and read nothing outside it. Asked as Q8 | A preview case per grant |
| D215 | 5.3, 6 | **Writes fit the journal.** 5.3's per-file limit becomes 224 KiB, and every write is measured as encoded input by `limits.ts`'s `measure()` against `inputBytes` (262,144, `kernel/src/limits.ts:29`): a call whose encoded input does not fit, as a file of quotes or control characters may not, is refused with `APP_INPUT_TOO_LARGE`, naming a smaller split. Section 6's `app-draft-write` keeps `files: Record<…>`, so a change across files lands as one revision when it fits and the builder splits larger ones itself. The results of `app-draft-read`, `app-export` and `app-version-list`'s manifests, the reads that return file content, are journaled with that content replaced by its digest, through the journal's `redact`. Replay after retention restores the record's current files and says so. `app-import` takes the package in chunks: `app-import-chunk { importId, seq, files }` (each within `inputBytes`), then `app-import-finish { importId }`. Both join section 6's table and `BUILDER_TOOLS` at `act`, with no undo (nothing exists until `finish`, whose undo is `app-artifact-delete`), and an unfinished `importId` expires after an hour, its chunks dropped | A whole file map exceeds `inputBytes`, and nothing says how a draft replays | Units per limit and for a chunked import |
| D216 | 13.1 (C0); D79; job 11 | **A kit-edited type's content is the shell's,** held for the type with the document's access, through `document-content-get` and `-set` with an optimistic revision; local where documents are; "collaborative" leaves job 11 until the collaboration service | D79 gives content to a type, and a kit type has no code to hold it; job 11's collaboration has no path across browsers in phase 7. Asked as Q9 | P7-C cases for schema, size and a stale revision |
| D217 | 13.2 (C0) | **Automations run once.** One executor per browser or desktop under a Web Lock; a run is `(automation, event seq)`, claimed before the call by an atomic insert-if-absent keyed by `(automation, event seq)`, in the automation's store and on the hosted lane on the server, and run only by the executor whose insert succeeded; then call, then ack; a crash between them is `interrupted`, not run again; an event past retention is `missed`; an action's own event triggers nothing; the creator's access is checked at each run. **Schedules leave phase 7** (asked as Q9) | 13.2 promises schedules with no time zone or missed-run rule, and a cursor alone does not stop a second tab, a second device or a crash running an action twice | P7-C cases for two tabs, two devices, a crash and retention |
| D218 | 12 (milestone A, P7-A9) | **Usage is keyed by person and scope,** so private projects in a shared profile stay apart | Today it is per person only | A scenario across two scopes |
| D219 | 6, 8 | **The builder's tools are refused on the host.** A builder-profile call to a command outside `BUILDER_TOOLS` is refused before dispatch; and a call naming another artifact than the session's is refused with `APP_NOT_BOUND`. **Bound** to the session's artifact: `app-artifact-get`, `app-draft-read`, `app-draft-write`, `app-check`, `app-preview`, `app-draft-log-list`, `app-publish`, `app-version-list`, `app-version-restore`, `app-export`, `app-artifact-delete`. **Unbound:** `app-create`, `app-import`, `app-import-chunk`, `app-import-finish`, `app-artifact-list`, `app-kit-list`, `app-usage-get` | `BUILDER_TOOLS` shapes the tool list only, so a steered builder could call any `app-*` command on any artifact | P7-A cases |
| D220 | 17 | **Account deletion (D184):** drafts, previews, self versions, installs, store namespaces, usage and automations are personal and deleted; team versions and their provenance stay, the publisher shown by an opaque id | Records are unclassified | The D184 suite gains them |
| D221 | 3.1 | **A stored artifact loads only as a worker app,** `kind = "view"` with `runtime = "worker"`, headless or not; any other kind is `APP_RUNTIME_REFUSED`, its code never loaded, even where it sets `runtime = "worker"` | 3.1 refuses a manifest without `runtime = "worker"`, but a `kind = "native"` manifest that sets it is not refused or tested | P7-A4 gains the case |
| D222 | Scenarios, 19 | **Runnable scenario states.** Named seed overlays selected by `seed:` tags replace states written in comments; `declared-document-type` reads `data.id` (`document-create` returns the record) and asserts an opened editor, not `editor` from `document-open`; `automation-runs` gets its event declared; members are B's hosted cases, since local mode has none; the runner registers `milestone-b/` and `milestone-c/` | These fail as written | `afd scenario validate` and the runner |

New codes join section 16 when the owner approves: `APP_CALL_ENDED`, `APP_TOO_LARGE_FOR_TEAM`, `APP_ID_TAKEN`, `APP_APPROVER_IS_PUBLISHER`, `APP_VERSION_NOT_PENDING`, `APP_VERSION_NOT_REVOCABLE`, `APP_PREVIEW_GRANT_REFUSED`, `APP_NOT_BOUND` and `APP_INPUT_TOO_LARGE`. Also corrected here, not a decision: 7.2's broken sentence ("…(P7-A4). and the stage shows…").

## Review 2026-12-05

Two fresh reviewers read `68725e97`, read-only, on Claude Opus 5.5: a trust and security review, and a general review with a walk of the jobs. Each said "revise". The revision answers every blocker; the improvements taken are listed after them.

### Blockers

| # | Finding | Answer |
| --- | --- | --- |
| S-B1 | The agent could run a draft with grants it chose, as the person, without asking, and read results back through the log | 3.7 and section 6: `app-preview` asks when grants or commands change, listing them; the log taints (D199) |
| S-B2 | Apps from an outside author were not taint sources | 3.7: each worker app instance from the store is a `whole` source, for answers, selection, notices, events and the log (D199); T10 |
| S-B3, G-B8 | The `store` namespace, keyed by workspace and instance, was shared between the author and installers and inherited by a reused slug | 3.7: per artifact id and person, preview separate, ids never reused, deleted with the artifact; T11, P7-A4 |
| S-B4 | `artifact-<slug>` breaks `INSTANCE_ID_PATTERN` | 5.3: the instance is the plugin id within the pattern; 3.1: the app record's `source` decides, never the id; a collision refuses the artifact |
| S-B5, G-B1 | `shell/builder` broke phase 5's specialist rules (domains, budget), had no way to ask the person, and no skill delivery | Section 8: a copilot session profile, not a specialist; `FORBIDDEN_SPECIALIST_DOMAINS` unchanged; the turn budget; skills bundled at build time with a 24 KiB test; the correct skills path (D195) |
| S-B6 | D189's gate not met: WKWebView, and Apple WebKit's copilot frame | 0.1 and 0.2: WKWebView is Safari's WebKit, so its row covers that engine's frame and worker; it is recorded before approval, as the status says; the macOS probe now has a 5 s limit |
| G-B2 | A worker app's manifest and layout were undefined; export could not round-trip | 5.3: manifest version 5's `[view] runtime`, the file table, `dist/` built by `app-check` and by export's Vite config; `loam app pack` accepts it from step 3; a deployment may list a worker app |
| G-B3 | The state machine contradicted itself | 5.2: two fields, `draft` and `publication` |
| G-B4 | `KernelInterface` selects a registry | Section 12: a journal field `surface`, registries unchanged |
| G-B5 | The agent could reach team publication through `app-publish`'s input | Sections 6 and 10: `app-publish` is self only; `app-publish-team` is a human command; P7-B2 |
| G-B6 | Milestone and step numbering disagreed | Section 1, section 20 and D198: A is steps 1 to 10, export included |
| G-B7 | D47's "a repository app can be edited in the builder" was dropped | 11.2: `app-import` for worker apps; section 18 for frame and native apps |

### Improvements

**Taken:** the M1 text now says the draft frame ran with `style-src 'unsafe-inline'`, names Firefox's loopback preference and the HTTP harness, and limits "what it shows" to the engines that counted packets (0.1, 0.2); the WebTransport refusal cites Firefox's per-URL report (0.3); the macOS probe's 5 s limit; D153's barrier restated per webview (3.2); `focus` only with frame focus (4.4); no `autocomplete` and a limited `type` (4.2); `Map` lookups (3.5); the coverage script's `=>` pattern fixed and its counts rerun (25, 13, 46 and 4), and the end-to-end run repeated with the icon's `icon` attribute, 11 of 11 again (0.5); the digest covers the bundles (5.1); usage counts the caller's own calls (section 12); the worker's console channel and its limits (3.3); `app-kit-list` in section 6; the document types path; the skills path; `frame-ancestors` in D191's row; `AppCheckReportV1` marked new with its real fields (section 9); `validateCommandSurface` joins `afd-testing`'s existing `./browser` entry; the MCP served lists named (section 6); the missing error codes (section 16); host context to the frame, and only the app port transferred (3.3); scoped ids for labels (4.2, 15); the property operation for live values (4.1); the architecture's other sentences named in the amendments; section 17's B test IDs; the 2 s check budget tested; install re-checks (D49) and shows grants, revocation stops handlers, calls and automations, an installed app cannot pass for a deployment app (section 10); `site.rs:38`; STATUS.md's overview date and phase 7's "waits for".

**Declined or deferred, with reasons:** none.

### Re-check of `758c540c`

A fresh reviewer, read-only, on Claude Opus 5.5, verified each blocker above against the code: all resolved. It found one new blocker and eight improvements, all taken in the next commit:

| # | Finding | Answer |
| --- | --- | --- |
| N1 (blocker) | D199's taint lowers every write of the builder's own loop to `ask` after its first log read, against section 6's modes; 3.7 and section 8 disagreed on whether the check report taints | A named exemption in 3.7, which the next re-check broke and which was replaced (below) |
| R1 | Non-network channels through `documents`, `projects` and `events` | Section 17: stated as accepted, shown at preview and install, the team-install write half left to B's amendment |
| R2 | `BUILDER_TOOLS` restricted nothing; `app-artifact-delete` missing | Section 8: `BUILDER_ONLY_TOOLS` leaves them out of ordinary sessions; delete added |
| R3 | Wrong citation for the agent gate | `kernel/src/late/index.ts:186` (`humanOnly`) |
| R4 | ARIA IDREFs outside the scoped list | 4.2: every ARIA IDREF attribute scoped |
| R5 | Reserved plugin names in the id derivation | 5.3: skipped, `isReservedPluginName` |
| R6 | `APP_KIT_UNKNOWN` and an install re-check code missing from section 16 | Both added (`APP_INSTALL_CHECK_FAILED`) |
| R7 | `KIT_ELEMENT_NAMES_V1` holds three Loam names worker views leave out | 4.2: `WORKER_KIT_ELEMENT_NAMES_V1` |
| R8 | How `checkApp` sees the bundles | Section 9: link first, then `checkApp` with the bundles at `dist/`; v5's `.js` entries |

### Re-check of the exemption, `ea0c8e65`

A fresh security reviewer tried to break 3.7's exemption and found four blockers, all taken: under a `documents` grant, a steered agent could rewrite and rerun a draft on the person's data unasked (B1); the check report quotes the draft's text (B2); text an injection left in a draft's files reached later untainted sessions (B3); the import exclusion had no record to enforce it and could be bypassed by copying (B4). The rule is now simpler: every artifact is a `whole` taint source, its files, report and export included, so B2 to B4 have nothing left to bypass; the exemption needs the session's stored artifact as its only source and a draft granted only `store`, `clock` and `random` (B1); and `app-preview` asks on changed code under any wider grant. Its improvements on the stored artifact, every way taint enters and the residual risk are in 3.7 and section 17.

### Re-check of `4b5ce811`

A third fresh reviewer found the four earlier blockers closed and two new ones, both taken: an artifact's command descriptions, contexts and skills reached every later session as tool prose, untainted (now described as a `whole` instance with shell-written lines, and `contexts[]` and `skills[]` refused); and the code-change check compared against the last preview, so a narrow revision between two wide ones laundered changed code (now a per-artifact, per-person baseline set only by a confirmation, and a write ends the preview). Its improvements are taken too: an unconfirmed preview is refused the shell's person-facing calls, the reads that carry artifact text are listed, the builder hand-off carries no text, and the agent's carrying of the person's data into their own draft is stated as accepted.

### Re-check of `1360fb87`

A fourth fresh reviewer found the third round's blockers closed and one more of their class: `[[agents]]` specialists, whose descriptions and instructions reach later sessions. The answer is to turn both deny-lists into allow-lists: an artifact's manifest holds only `ARTIFACT_MANIFEST_KEYS`, and an unconfirmed preview may call only a named handful, with its view tab closed. Its improvements are taken: names are a stated residual channel with limits, and 13.3 grades an artifact on what a copilot is shown of it.

### Re-check of `6e74258c`

A fifth fresh reviewer found the `[[agents]]` blocker closed and the preview's allow-list sound but for `app-route-set`, which is dropped. One blocker of the same class remained: the shell's catalog reads (`app-command-list`, `app-get`, `palette-search` and the rest of `CATALOG_READS`) returned an artifact's descriptions and grant reasons to an untainted session. They now taint with the artifact as their source, as phase 5 already does for a mounted instance. Each command's kept keys are named, and the shell's line names the instance by id, never its title.

### Re-check of `43f2f64c`

A sixth fresh reviewer, checking every shell read, found one path left: records an artifact writes through its grants (a document, a project name, a setting, an event, a notice, an overlay) were read back by later sessions as the shell's. 3.7 now keeps a provenance row for each, as phase 5's T20 does for what an app received, and any read that carries one taints by the artifact; one sentence closes the class. Whether run and session records carry taint between sessions is phase 5's question for every source, filed as a follow-up.

### Re-check of `ed56f5dd`

A seventh fresh reviewer found the sixth round's path closed and one more, the one T20 closed for mounts: a native app that received a record an artifact wrote answered later untainted. 3.7 now passes the artifact's row on to any app instance that receives such a record, as T20's rows pass on; a record an automation writes from an artifact's event carries the row; rows outlive the artifact; T10 names both.

### The pull request's review, `63437607`

`prepare-pr`'s first review of the merged head: Claude Opus 5.5 (high) and GPT-6.2 Astra (high), on the same brief. Both said "revise", with nine blockers between them and eleven improvements, two of which overlap; every one is taken:

- **The jobs as files** (both): the 13 scenarios are written and checked ("Jobs and scenarios").
- **The manifest's command keys** follow the core schema (`effects`, `input_schema`; 3.7).
- **Confirmations bind the revision shown** (`app-preview` and `app-publish` take `revision`; section 6), and `app-publish`'s confirmation shows the grants, the commands and the diff against the person's baseline.
- **Versions keep their files** (5.1), for restore, export, the approval diff and install's re-check.
- **Deleting an artifact keeps others' installed copies and data,** and is refused while a team version is live (`APP_ARTIFACT_INSTALLED`).
- **A preview runs beside an installed copy** under `(instance, copy)` ports (7.2).
- **Import makes a renamed copy on a collision** (11.2); **a headless export** has no view entry (11.1).
- **Smaller:** the broker enforces the log's limits; the 0.2 summary is stated per shape; the events of 4.3, the token count, step 4's commands, `APP_ARTIFACT_LIMIT`'s suggestion and the architecture's command list are corrected; the profile bundles a worker-view excerpt of `loam-design` and the colour lint is dropped; the autofill claim is narrowed with a P7-A2 case; STATUS.md is brought up to date.

The focused pass on those fixes (Claude Opus 5.5, high, at `f1187c48`) found two blockers in the new scenarios, a seeded id that `describe-an-app` reused and a draft manifest too thin to pass its own check, and eight smaller gaps; all are taken: `describe-an-app` builds a Pantry app, `draft-cannot-leave` writes whole version 5 manifests and asserts what the confirmation shows, `p7-base` seeds the agent's `act` row, a version's decided fields are named apart from its immutable ones (5.2), a worker app names its own commands without their domain so an imported copy runs renamed (4.7), and section 6 and 16 carry the missing codes, `renamed` and the order of refusals.
## Follow-ups

| Date | What | Where |
| --- | --- | --- |
| 2026-12-05 | Open a phase 7 epic and move #887 and #888 under it; #1541 is at its sub-issue limit | **Done 2026-12-05:** [#4314](https://github.com/lushly-dev/afd/issues/4314), under #1541, holds #887 and #888 |
| 2026-12-05 | When E2's `webrtc 'block'` tripwire fires in an engine, decide whether outside views may run in a frame there under that directive (D189's option) | Section 17 |
| 2026-12-05 | Whether a run or copilot session record (`run-get`, `copilot-session-get`) read by another session carries its sources' taint. Phase 5's 5.3 does not say; the question is phase 5's, for every source, not the builder's alone | Phase 5's 5.3, by amendment |
| 2026-12-05 | Measure the TypeScript strippers if Q2 is answered (b) | 5.3 |
| 2026-12-05 | Let a builder session's bound commands omit `artifact`, which is then the session's (D219): `build-pantry` names none, since a script cannot know the id `app-create` gives. Mark `artifact` optional there in section 6's tables, and have step 9's dispatcher fill it (step 1, [#4384](https://github.com/lushly-dev/afd/issues/4384)) | Sections 6 and 8, step 9 |
| 2026-12-05 | D203 gives a batch a `seq` and numbered chunks but no wire shape. Step 2 built `{ seq, ops, part?, parts? }`: `seq` rises with each batch (a repeat or a fall is `batch`; a gap is accepted, though D203's SDK never drops a batch, so whether the renderer refuses a gap is open); a resync is `parts` batches with consecutive `seq` and `part` 1 to `parts`, with no cap on `parts`, each part checked and applied as it arrives to a detached tree that replaces the live one on the last part; a batch-level refusal is `['x', reason, { seq }]` (`{ seq: null }` when it had none), a batch over 1,000 operations is `limit` and one malformed or out of order is `batch`. A refused `m` still answers `['mr', callId, null]` so a caller never waits. 4.5 caps every refusal at 100 reported a second, so a batch's own refusal could go unreported and the worker would believe it applied; step 2 reports each batch's refusal outside that cap, which then counts operations' refusals only. Write the shape into 4.1 and 4.5, decide whether a `seq` gap is refused, and say which reading of 4.5's cap holds, before step 3's SDK runtime depends on it (step 2, #4411) | **Gap decided 2026-12-06 by the owner** and built by step 3 ([#4441](https://github.com/lushly-dev/afd/issues/4441)): a gap is refused with `batch`, as a repeat or a fall, and the shape is in 4.1 and D203. **Cap decided 2026-12-06 by the owner** ([#4501](https://github.com/lushly-dev/afd/issues/4501)), as step 2 built it: a batch's own refusal is always reported, outside the cap, which counts operations' refusals only; written in 4.5 and D203 |
| 2026-12-05 | 3.3 does not say what the worker receives or how many views a frame holds. Step 2 posts `{ kind: 'loam.worker-view', context }` to the worker with the ports `[tree, app]`, in that order, and the frame takes one worker view for its life, ignoring a second start. Write both into 3.3 (step 2, #4411) | **Done 2026-12-06** by step 3 ([#4441](https://github.com/lushly-dev/afd/issues/4441)): both are in 3.3 |
| 2026-12-05 | 3.4's handler worker needs its own start message from the shell (kind and ports undecided) and a bootstrap path that passes only the app port; step 2's bootstrap starts views only. P7-A3's handler-worker clause runs with it (step 2, #4411) | **Done 2026-12-06** by step 3 ([#4441](https://github.com/lushly-dev/afd/issues/4441)): `handlers.html` and `loam.worker-handlers`, in 3.4; P7-A3's unit and bundle halves hold it, and its browser half waits for the shell's side (below) |
| 2026-12-05 | 3.6's `APP_WORKER_UNAVAILABLE` needs a way for the frame to tell the shell that `new Worker` failed; the frame has no message to its parent today. Decide the message with the shell's side of the worker view (step 2, #4411) | 3.3, 3.6, section 16; the step that opens worker views in the shell |
| 2026-12-05 | 4.1 says setting the `value` attribute does not change what a person typed. On Violet's FAST fields the attribute reflects to the property, so it does; P7-A2 asserts only the property operation. Correct the sentence (step 2, #4411) | 4.1 |
| 2026-12-05 | P7-A2's autofill record measures filling (`:autofill`) only, in Playwright's fresh profiles, which hold no saved card or password: no engine filled a field labelled for either, which does not show whether an engine would offer one. After review, the renderer sets `autocomplete="off"` on `violet-text-field` and `violet-text-area` itself; Violet's text field passes it to its inner input in all three engines (P7-A2 asserts it), but its text area has no `autocomplete` binding, so there it does nothing. A worker still may not name `autocomplete` (4.2). Confirm that in 4.2, and decide whether a profile with saved data is needed before milestone A's exit (step 2, #4411) | 4.2, P7-A2 |
| 2026-12-05 | 4.6 names the focus ring `size.space.xs`; Violet's export has no such token, and the frame uses `size.focus-ring.width` with `color.focus.ring`, as design.md's view ring does. Align 4.6's text (step 2, #4411) | 4.6 |
| 2026-12-05 | The SDK's `WORKER_KIT_ELEMENT_NAMES_V1` (4.2) is step 3's; its test should equal the Violet tags of `RENDERER_ALLOW_LIST` (`@lushly-dev/loam-renderer`), which step 2 lists in `scripts/allow-list.mjs` (step 2, #4411) | **Done 2026-12-06** by step 3 ([#4441](https://github.com/lushly-dev/afd/issues/4441)): `remote.test.ts` holds it equal |
| 2026-12-05 | 4.4 gates only the `focus` method on frame focus. Violet's `show` and the `open` attribute on `violet-select` focus its listbox on the next frame, and `reportValidity` focuses an invalid control, so step 2 refuses all three with `focus` while the frame does not have focus, as T13 needs. Attaching an open select focuses it too, so an insert that would attach one is refused with `focus` then, and a resync ending then closes each open select and reports a `focus` refusal for its `open`. Name them in 4.4 (step 2, #4411) | 4.4, T13 |
| 2026-12-05 | The `pattern` type admits any expression of up to 256 characters, which Violet's field passes to the native input. One with catastrophic backtracking can hang on a value of a few dozen characters, whenever the field's value changes, by a person or by the property operation, so the 4,096-character limit does not bound it. Where an engine runs a cross-origin frame on the shell's own thread (without site isolation, as WebKitGTK and possibly WKWebView may), the hang freezes the shell too; a review asked for a restriction. Decide whether 4.2 limits `pattern`'s grammar or drops it (step 2, #4411) | 4.2, T9 |
| 2026-12-06 | `deployment write` gives the shell `frame-src` the sandbox origin only when a view, a mounted `ui://` view or the copilot is listed, and `'none'` otherwise, which blocks the renderer frame while it still fires `load` (P7-A3's desktop suite, whose deployment listed no view, had every frame blocked on WebKitGTK; it now lists a view app). A deployment whose only apps are worker apps must frame the sandbox origin too: decide what names it, before worker views open in the shell (step 2, #4411) | **Done 2026-12-06** by step 6 ([#4502](https://github.com/lushly-dev/afd/issues/4502)): the shell's `frame-src` names the sandbox origin whenever the deployment sets one, and `'none'` otherwise, in `deployment write` and the desktop's materializer alike |
| 2026-12-06 | Register `P7_AUTONOMY` (`groceries` / `groceries-item-add` -> `act`) in `p7-base` once worker app instances load (`autonomy-set` requires a loaded instance; step 4 registered the Groceries artifact in `seeds.ts`) | **Done 2026-12-07** by step 8 ([#4564](https://github.com/lushly-dev/afd/issues/4564)): `p7-base` writes the row itself, since Groceries is installed only once a scenario publishes it; the boot's settle keeps it orphaned until then, and the settle after `app-publish` restores it |
| 2026-12-06 | Wire `app-kit-list` to `@lushly-dev/loam-renderer`'s generated allow-list (`allow.generated.json`) and assert P7-A2 equality once both step 2 (`packages/renderer`) and step 4 have landed (step 4 ships `kitAllowList` injection and default 11 Violet + 16 HTML elements while step 2 is in flight) | **Done 2026-12-06** by step 2 (#4411): `kit-list.test.ts` holds the default list equal to `RENDERER_ALLOW_LIST`, a form's validity methods and the renderer's 58 global attributes added; the kernel keeps its written-out copy, since its bundle has no room for the generated file |
| 2026-12-06 | `p7-events`' handlers call `ctx.events.publish`, which 4.7 and D205 do not define; step 3's `ctx.events` has `list` only. C0 decides `publish`'s shape and grant (step 3, #4441) | 13.2, D205; C0 |
| 2026-12-06 | 4.7 has the broker add the instance's domain to an own command's name, but a view's `client.call` also names shell commands (`document-list`), which carry no domain. Step 3's view client posts the name as written; decide how the broker tells the two apart, for instance by the manifest's own command names (step 3, #4441) | **Decided 2026-12-06 by the owner** ([#4501](https://github.com/lushly-dev/afd/issues/4501)): a name is the app's own exactly when its manifest declares it, and `app-check` refuses an app command whose name without its domain is a shell command's (`APP_COMMAND_CONFLICT`); written in 4.7, 3.3, section 9 and section 16. `app-check`'s side is built by #4501; the broker's is step 6's ([#4502](https://github.com/lushly-dev/afd/issues/4502)); **done** by step 6, whose broker routes by it (4.7) |
| 2026-12-06 | `AppStoreV1` names its write `put`; Groceries' handlers (`p7-drafts.ts`) call `ctx.store.set`. Step 3's worker store takes both; name one in 4.7 or 3.7 (step 3, #4441) | **Decided 2026-12-06 by the owner** ([#4501](https://github.com/lushly-dev/afd/issues/4501)): `put` only, written in 4.7 and 3.7; Groceries' handlers and `build-pantry`'s call `put`, and the worker store's `set` alias is dropped |
| 2026-12-06 | `readManifest` reads version 5 in every package, so until step 6 loads worker apps the kernel refuses one with `APP_WORKER_UNAVAILABLE` (`apps/entry.ts`), and so does `loam deployment check` (`deployment-analysis.ts`), which gives it a refused boot record that the hosted relay never reads grants from; section 16's row speaks of an engine only. Step 6 replaces the refusal, or 16 widens the row (step 3, #4441) | **Done 2026-12-06** by step 6 ([#4502](https://github.com/lushly-dev/afd/issues/4502)): the kernel and `loam deployment check` load a worker app, and the hosted relay reads its grants and `[[calls]]`; `APP_WORKER_UNAVAILABLE` is left for a host that cannot start a worker, as section 16 says |
| 2026-12-06 | The desktop's packed-manifest check (`desktop/src-tauri/src/plugin_validate.rs`, `parse_packed_app_manifest`) admits `manifest_version` 1 to 4, so it refuses a packed version 5 manifest, failing closed. Widen it with the step that loads worker apps there (step 3, #4441) | **Done 2026-12-06** by step 6 ([#4502](https://github.com/lushly-dev/afd/issues/4502)): `parse_packed_app_manifest` admits version 5, `runtime` is `frame` or `worker` there and refused under versions 1 to 4, and a worker app's entries end in `.js` |
| 2026-12-06 | P7-A3's browser half for handler workers (a real `handlers.html` starting a worker in three engines, answering a call) needs the shell's side of 3.4, which no step has yet sent the start message from. Run it with the step that opens worker apps in the shell (step 3, #4441) | **Done 2026-12-06** by step 6 ([#4502](https://github.com/lushly-dev/afd/issues/4502)): the chrome's `openHandlerWorker` (`chrome/src/view/handler-worker.ts`) starts `handlers.html`, and `web/test/browser/renderer.test.ts` holds a call, its store request on the call's port, its console line and no `RTCPeerConnection` in Chromium, Firefox and WebKit |
| 2026-12-06 | D205 says a throw answers `HANDLER_THREW` "with the message and no stack", which reads either as the thrown message or as the kernel's own. Step 3 keeps phase 1's 9.7 (the result says only that the handler threw, and the thrown text goes to the app's console), since a result is journaled and draft code is the least trusted Loam runs; confirm the reading in D205 (step 3, #4441) | **Decided 2026-12-06 by the owner** ([#4501](https://github.com/lushly-dev/afd/issues/4501)): step 3's reading; written in D205 and 4.7 |
| 2026-12-06 | A resync for a backlog over 1,000 operations rebuilds the tree from the mirror and sends the method calls still waiting after it, so a call made before its element was removed answers `null` where, sent in order, it would have run. Decide whether 4.4 or D203 keeps a call's place among the operations through a resync (step 3, #4441) | **Decided 2026-12-06 by the owner** ([#4501](https://github.com/lushly-dev/afd/issues/4501)): it does not; a call waiting when a backlog's resync rebuilds the tree answers `null` and is never sent, whether or not its element survives, written in 4.4, 4.7 and D203. The SDK's `startResync` answers them so since #4501, after a refused batch too (P7-A3's backlog and refusal cases); step 3 had sent them after the resync |
| 2026-12-06 | 4.5's rate counts batches in each calendar second at the renderer; the SDK paces 64 in any 1,000 ms by its own clock, so a delivery delay can still land 65 in one renderer second, refused with `rate` and answered by a resync. Measure whether that happens under load before milestone A's exit (step 3, #4441) | 4.5, D203; P7-A2 |
| 2026-12-06 | D204 has Acorn's size join 14.2, whose only builder row is step 7's `builderMinified` (the builder section). `app-check`'s chunks are not the section: `check` (Acorn, the remote entry's text and the rules) measures 156,255 bytes minified and 48,903 gzip, and the host's `app-check` port 35,322 minified, both loaded on the command's first run. Decide whether 14.2 gains a row for them or `builderMinified` counts them (step 5, #4458). Step 7 decides nothing: `builderMinified` counts the `builder` chunk alone, 20,398 bytes minified, which loads `app-check` only through the kernel | 14.2; open |
| 2026-12-06 | Step 5 leaves first paint 25 bytes under its ceiling (366,475 of 366,500) and the kernel's `late-settings` chunk 11 (149,989 of 150,000); the next step that adds a shell command name or host option will need an amendment (D115) or a saving (step 5, #4458) | 14.1; `web/scripts/ceiling-amendments.mjs` |
| 2026-12-06 | Section 9's `APP_KIT_UNKNOWN` row names tags, attributes and events; step 5 also warns of a method a view's code names literally (`el.call('name')`), as 4.4's allow-list holds methods. Confirm methods in the row (step 5, #4458) | Section 9, 4.4 |
| 2026-12-06 | 3.7 lists the manifest's tables but not every table's keys. Step 5 allows the root's `manifest_version`, `protocol` and `afd_contract`; the plugin's `id`, `title`, `version`, `kind`, `domains` and `description`, which is the author's prose; a resource's `uri`, `path` and `title`; a grant's `name`, `reason` and `required`; and `expose`'s `palette`, `agent`, `mcp`, `cli` and `apps`. It holds `const` strings to the identifier rule as `enum` values, and refuses a schema nested past 32 levels rather than read it in part. Confirm the list in 3.7, `plugin.description` deliberately (step 5, #4458) | 3.7 |
| 2026-12-06 | 5.3 says the remote entry is prepended from the shell's copy "whose version the digest includes". Step 5 builds the copy with `REMOTE_ENTRY_VERSION` (the SDK's version and the text's digest) but writes no version into the report or the stored bundles; `app-publish`'s digest should read it (step 5, #4458) | **Done 2026-12-07** by step 8 ([#4564](https://github.com/lushly-dev/afd/issues/4564)): `app-check` stores the remote entry's version with a pass, and a version's digest covers it with the files and both bundles |
| 2026-12-06 | 5.3 does not say what the linker refuses beyond imports. Step 5 refuses, each as `APP_BUNDLE_FAILED`: an exported `let` or `var`, by declaration or export list, and an exported function or class the module assigns, since its modules' exports are copied once they have run; an import cycle, a top-level `await` (`await using` among them) and `import.meta`; a name beginning `__loam$`, the linker's; `<!--`, which a classic script reads as a comment; a name two `export *` give from different modules; and a manifest whose `[view] handlers` is not `dist/handlers.js` or whose view `path` is not `dist/view.js`, every worker app having handlers (11.1). Write them into 5.3 (step 5, #4458) | 5.3, D204 |
| 2026-12-06 | Section 9's code rules read syntax, which code can always hide from (a value's `constructor` reached through an alias, say). Step 5 refuses, beyond the table: any reference to `eval`, `Function` or `importScripts`; `globalThis` or `self` read other than by a property written out, so passed on or read by a computed name; a call of a `constructor` member, `new this.constructor()` in a class among them, and `.constructor.constructor`; and a timer given a string. The worker's policy, with no `'unsafe-eval'`, and its lack of a DOM remain the boundary. Confirm the rules in section 9 (step 5's review, #4458) | Section 9 |
| 2026-12-06 | **Weakened gate.** P7-A5 holds `app-check` of a 2 MiB draft to 2 s, but CI runs the kernel's suite only under V8 coverage (`pnpm check`, `loam.yml`), which slows the check by a factor that depends on the machine and its load (0.8 s plain and 1.7 s covered on Hero; 7 to 10 s covered in ci.yml's `pnpm check`). A ratio of a 2 MiB to a 1 MiB draft was as noisy there (2.75 for linear code) as the gap between linear and quadratic. So under coverage the test holds only a 30 s bound, which catches a hang or a catastrophic regression: CI enforces neither the 2 s nor linear growth, and the 2 s is held only on an uninstrumented run, which no CI job makes. Awaits the owner's decision on an uninstrumented CI timing run ([#4489](https://github.com/lushly-dev/afd/issues/4489); step 5, #4458) | **Resolved 2026-12-06 by the owner's decision** ([#4501](https://github.com/lushly-dev/afd/issues/4501)): `loam.yml` runs the timing test alone with coverage off after the covered units, through `kernel/scripts/p7-a5-timing.mjs`, which fails unless that test ran and passed; the runner took 0.83 s at the fastest of three ([run 47755401871](https://github.com/lushly-dev/afd/actions/runs/47755401871)), so it holds the spec's 2 s, and the covered run's 30 s stays a backstop. Written in section 9; closes #4489 |
| 2026-12-06 | A preview's commands are journaled by their full names on `copy: 'preview'`, but a replay opens no preview, so a replayed entry of one finds no command; and the kernel's `mutations` map, which journal ordering reads, holds no preview command, so a preview's write is ordered as a read. Decide whether a preview's calls are journaled, and if so how a replay reaches them (step 6, #4502) | 7.2; phase 2's section 10 |
| 2026-12-06 | 3.7 confirms a preview by the stage's "Run with my confirmation". Until the stage exists (step 7), step 6 counts the person's own `app-preview` and a confirmed rerun of an agent's as that confirmation, and an agent's that runs unasked (its baseline matched, untainted) opens the preview unconfirmed. The stage reaches a preview's view broker through the builder's `previewView`, which no kernel seam exposes yet (step 6, #4502) | **Done 2026-12-07** by step 7 ([#4563](https://github.com/lushly-dev/afd/issues/4563)): the stage's "Run with my confirmation" is the person's own `app-preview`, on a trusted click alone, and the kernel exposes `previewView` and `previewEnd` to the stage |
| 2026-12-06 | P7-A4's "an installed copy and a preview of the same artifact run at once" waits for step 8, which installs a copy. Step 6 refuses a preview whose id or domain a loaded app holds (`APP_INSTANCE_CONFLICT`); step 8 must exempt the installed copy of the same artifact, and register `P7_AUTONOMY` once Groceries is installed (step 6, #4502) | **Done 2026-12-07** by step 8 ([#4564](https://github.com/lushly-dev/afd/issues/4564)): a preview's holder check skips the installed copy of its own artifact, and P7-A4's case runs both, each with its own handler worker and store namespace (`versions.test.ts`) |
| 2026-12-06 | `app-preview` is exposed to the palette and the agent, not to MCP or the CLI, since a preview lives in the person's page; `app-draft-log-list`, a read, is exposed everywhere. Step 9's builder session tools reach `app-preview` through the agent registry; confirm the exposure in section 6 (step 6, #4502) | Section 6; step 9 |
| 2026-12-06 | 3.7 and section 6 have `app-preview`'s confirmation show what changed in the code since the baseline. Step 6's shows the grants with their reasons and the commands, and asks on a changed digest, but carries no diff: the baseline keeps the digest, not the bundles. Decide whether the baseline keeps the bundles or the stage computes the diff (step 6, #4502) | 3.7, section 6; still open after step 7 (#4563), whose stage runs a preview on the person's click and shows no diff |
| 2026-12-06 | The shell's worker view (`chrome/src/view/worker-view.ts`: a worker app's view in the renderer frame, its context, theme and calls) has unit tests only; no browser test starts one through a real renderer frame. Add one with step 7's stage, which shows a preview's view (step 6, #4502) | **Done 2026-12-07** by step 7 ([#4563](https://github.com/lushly-dev/afd/issues/4563)): `web/test/browser/apps/builder.test.ts` opens the starter's worker view on the stage, in a renderer frame on the sandbox origin, in Chromium |
| 2026-12-06 | Phase 4's settled calls have a modal's cooldown and journal each refusal; a preview's calls (`builder/preview.ts`, `previewClient`) take the scope and rate limit of an installed copy's but neither of those. Decide whether a preview's calls are held to them (step 6's review, #4502) | 3.7; phase 4 |
| 2026-12-06 | The kernel refuses a worker app's call to another app's command, as it has no `calls` grant (4.7), but the hosted relay and the desktop's packed-manifest check still admit a worker app's `[[calls]]`. Refuse it there too, or have `app-check` warn of it (step 6's review, #4502) | 4.7, section 9; relay, `plugin_validate.rs` |
| 2026-12-06 | A change of person ends every open preview (`end-all`, wired to the person's change), but no test drives a person change with a preview open. Add one with step 7's stage (step 6's review, #4502) | P7-A4; step 7 did not add it (#4563): the step that next touches a preview's end |
| 2026-12-06 | The handler worker's frame tells the shell `new Worker` threw (`dev.loam/worker-unavailable`, answered `APP_WORKER_UNAVAILABLE`), closing the 2026-12-05 row above for handlers. Still open: a worker that fails to load after it was made (its `error` event before ready) ends in the readiness timeout, and a worker view's renderer frame (`renderer/src/bootstrap.ts`) has no such message, so a view whose worker cannot start shows nothing. Add both with the browser test of the worker view (step 6's review, #4502) | 3.3, 3.6; still open after step 7 (#4563), whose browser test drives only a view that starts |
| 2026-12-06 | A preview checks its artifact's revision on every call, so a write in another tab ends it on its next call, not at the write; its view keeps showing until then. Decide whether the shell's cross-tab signal ends it at once (step 6's review, #4502) | 3.7 |
| 2026-12-07 | Installed copies load at boot and on `app-publish` for the shell's person; a change of person does not reload them, so the next person's installs appear only after a reload, and the previous person's stay listed until then, each call refused with `APP_NOT_OWNER` (step 8, #4564) | Section 10; step 7 or milestone B's install |
| 2026-12-07 | A deployment that lists no apps never loads the apps runtime, so `app-publish` refuses with `APP_WORKER_UNAVAILABLE` and no installed copy loads at boot there. Decide whether the builder loads it on demand (step 8, #4564) | Section 10, section 16 |
| 2026-12-07 | `app-publish`'s confirmation shows the grants with their reasons and the commands, but no diff against the person's baseline or the last version, as `app-preview`'s carries none (step 6's row above) (step 8, #4564) | Section 6, 3.7; step 7 |
| 2026-12-07 | `app-usage-get` counts journaled calls only, and a call refused by its input schema is not journaled, so it is neither a call nor a failure. Decide whether section 12's `failures` include them (step 8, #4564) | Section 12 |
| 2026-12-07 | Phase 1's console app is native and calls without `surface: 'console'`; step 7's stage console should pass it, so its form submissions count under `console` (step 8, #4564) | Section 12; step 7 |
| 2026-12-07 | An app's call options other than `level` and `scope` reach the kernel's `run` (`apps/port.ts`, `checkedCall`'s `rest`), so a native app passing `copy: 'preview'` reaches the person's preview registry. Native apps are the deployer's trusted code and the view and handler brokers pass `level` alone, but the port should drop `copy` (found by step 8, #4564; since step 6) | `apps/port.ts`; 7.2 |
| 2026-12-07 | Section 6 promises `app-version-restore` an undo, but a restore over a draft whose changed files do not fit one call (`inputBytes`) has none. Step 8 refuses such a restore with `APP_INPUT_TOO_LARGE` before it changes anything; decide whether the builder keeps the replaced draft instead, so the restore can run (step 8's review, #4564) | Section 6, section 16 |
| 2026-12-07 | `app-check` does not refuse a manifest whose `plugin.id` or `plugin.domains` is not the artifact's id, so a preview runs such a draft and only `app-publish` refuses it (`APP_INSTANCE_CONFLICT`); decide whether `app-check` reports it, so the pass the builder shows already says so (step 8's review, #4564) | 5.3, section 6 |
| 2026-12-07 | An installed command's call refused by its own input schema carries no result labels, so its error, which can quote the author's `pattern` or `enum`, reaches a copilot untainted; a handler's own failure is tainted (step 8's review, #4564) | 3.7 |
| 2026-12-07 | 7.1 puts the list of the person's artifacts in the sidebar and the copilot's `builder` profile in the inspector. Step 7 lays the list out in main beside the stage, since a section's sidebar content is a first-paint layout record (the documents section's `loam-tree` sidebar), and leaves the inspector to step 9's profile. Decide whether the list moves to the sidebar with step 9 or 7.1 says main (step 7, #4563) | 7.1; step 9 |
| 2026-12-07 | 7.2's "Ask the builder to fix" sends the findings to the builder agent, which is step 9's session; section 8's `shell-open` of the builder needs `shell-open` to take `builder` (its `section` enum lists the five others). Both wait for step 9 (step 7, #4563) | 7.2, section 8; step 9 |
| 2026-12-07 | The builder's browser suite runs in Chromium only, as the shell's other sections do. A probe in WebKit found New's App did nothing on a pointer click (the keyboard opened the builder; the item is the same `violet-menu-item` with the same `invoke` handler as a document type's, so a type's may share it; [#4572](https://github.com/lushly-dev/afd/issues/4572)), and in Firefox the page crashed during axe with the stage's console open. Neither is explained; decide whether `vitest.engines.config.ts` takes the builder (step 7, #4563) | P7-A4; `vitest.engines.config.ts` |
| 2026-12-07 | 11.1's `.zip` download, written in the page, and 11.3's "Promote" action, which opens export with its checklist, are the builder section's; step 10 built the commands only, and step 7's section ([#4582](https://github.com/lushly-dev/afd/pull/4582)) landed beside it without them. Add both to the section, on the desktop and in a browser (step 10, #4583) | 11.1, 11.3; a later builder step |
| 2026-12-07 | D215 gives a chunked import an hour but no bound on how many a person holds, nor when the hour starts. Step 10 holds at most four unfinished imports per person (`APP_ARTIFACT_LIMIT`, `limit: 'imports'`), each within 5.3's 2 MiB, and runs the hour from the first part. Confirm both in D215 or 11.2 (step 10, #4583) | D215, 11.2 |
| 2026-12-07 | 11.2's rename names `plugin.id`, `plugin.domains` and the commands' prefixes, but a resource's URI must begin `ui://<plugin id>/`, so a renamed app with a view would fail `app-check`. Step 10 also renames each `ui://<id>/` prefix and the commands surfaces name, by path, never a grant's or a call's ([11.2's record](#as-built-by-step-10)), and refuses a manifest it cannot rename line by line. Confirm in 11.2 (step 10, #4583) | 11.2 |
| 2026-12-07 | The export's `package.json` names Vite `^8.3.0` as text in the kernel, which no dependency update reaches, and the SDK as a peer at `*`. Decide whether an export names Vite at all, and which SDK range it gives once the SDK is published (step 10, #4583) | 11.1 |
| 2026-12-07 | The scenario runner (`@lushly-dev/afd-testing`'s evaluator) reads every key of an `expect` as a dotted path, so `files: { package.json: ... }` looks for `files.package.json` and a file's name cannot be asserted. `export-and-import`'s export step now asserts `files: { exists: true }` and the package's name, and P7-A8's units assert the files' text. Decide whether the runner tries a key as written before splitting it, in each language's runner (step 10, #4583) | `export-and-import`; the runners |
