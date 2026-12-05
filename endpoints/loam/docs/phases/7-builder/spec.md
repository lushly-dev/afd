# Phase 7 specification: the builder

Epic: [#1541](https://github.com/lushly-dev/afd/issues/1541), Loam's. File new work for this area as its sub-issue.

| Field | Value |
| --- | --- |
| Phase | 7, the builder ([architecture section 9](../../architecture.md#9-phases)) |
| Owner | **Approved by the owner 2026-12-05**, with Q1 to Q8 as recommended (D190 to D196). The phase 7 owning agent implements |
| Read first | [STATUS.md](../../STATUS.md); D47, D48, D49, D54, D59, D62, D79, D83, D171, D184, D185 and D189 in the [decision log](../../decisions.md); the [phase 1 specification](../1-app-contract/spec.md)'s sections 6 and 12; the [phase 3 specification](../3-identity/spec.md)'s 2.5 and 7.1; the [phase 4 specification](../4-settings/spec.md)'s limits; the [phase 5 specification](../5-copilot/spec.md)'s 3.2, 6, 9.5 and 9.8; the [phase 6 specification](../6-hosts/spec.md)'s sections 6 and 7 |
| Elevation | Exact shapes, names, files and tests where a decision is made here; where a step finds a decision this document does not make, it stops and amends this document by pull request |

## Status

- **State:** drafted 2026-12-05 by the design sub-agent, after the owner's D189 (2026-12-05) lifted the gate on this specification. **Revised the same day** after two independent reviews of `c1951982` (GPT-6.2 Astra at `high`: 24 blockers and 6 improvements; Claude Opus 5.5: 10 blockers and 26 improvements, many the same; both "revise"). Every finding is answered in the text; [Review](#review) lists them. Two re-checks followed, the last approving. **Approved by the owner 2026-12-05**, Q1 to Q8 as recommended, recorded as D190 to D196. **Next:** step 1.
- **Last verified:** 2026-12-05 against `main` at `1de8c2be`; each claim names its file.
- **Step 0a, the spike,** ran on 2026-12-05 in Chromium, Firefox, WebKit, WebView2, WebKitGTK and WKWebView; [section 0](#0-the-spike-step-0a) records its results, which set 4.2's policy, 4.3's renderer and runtime, 4.4's allow-list and section 15's budgets.
- **Done:** this draft, its fifteen scenario files and seed list, and step 0a.

## What this phase serves

The architecture's phase 7 row: "App from New, the console as the first stage, the builder agent with the SDK and design skills, `app-check` in the shell, sandboxed preview, the publish lifecycle with versions, changelogs and owner approval, the usage view (`app-usage-get`), export to a package, the document type kit, app-declared triggers and actions, affordance tests." Its exit: "A person with no repository describes an app to the copilot; the agent builds a draft that passes `app-check` and runs sandboxed on the console; an owner approves it for the team and a second person installs it; `app-export` yields a package the repository workflow accepts; an affordance test grades the app's commands."

### Carried from earlier phases, answered here

| Item | Where it is answered |
| --- | --- |
| D189: a view whose author is not the deployer runs its code in a worker, rendered by a first-party frame from an allow-list of kit components | Section 3 (the `worker` kind) and section 4 (the runtime and the renderer) |
| D189 and #3323: re-measure WebRTC from a view and from the copilot frame in each engine and webview, and measure the renderer's size and kit coverage, before approval | [Section 0](#0-the-spike-step-0a) |
| Phase 1's 12: phase 7's sandbox policy for drafts starts from the WebRTC gap ([P1 2732](../1-app-contract/spec.md#12-security)) | 4.2 |
| Phase 1: "A builder's artifact (phase 7) writes JSON directly" (P1 306); the shell's `app-check` reuses `checkApp` with `validateCommandSurface` injected (P1 2574, 2617) | 5.3 and section 6 |
| Phase 1: affordance grading is phase 7's (P1 1089, `packages/testing/src/index.ts:4`) | Section 11 |
| Phase 2: #710, a view's size, rate and storage limits, open for phases 6 and 7 | 4.5 |
| Phase 5: `app-usage-get` is phase 7's (P5 1288) | Section 10 |
| D171: per-app durable event cursors (`event-ack`) deferred to phase 7's automations | 13.3 |
| Phase 1's catalog: `ui.automations` is served from phase 7 (`manifest/src/catalogs.ts:132`) | 13.2 |
| D47: "a repository app can be edited in the builder through the same commands" | 9.8, `draft-import` |
| Trajectory R2: an app's `skills[]` reach the copilot. Today only agent packs' skills reach a run (`kernel/src/late/packs.ts:457`) | 8.2 delivers the shell's own; an app's own stay R2's |

## Questions for the owner

**Answered by the owner 2026-12-05: each as recommended** (D190 to D196).

| # | Question | Recommendation | Sections |
| --- | --- | --- | --- |
| Q1 | **What phase 7's exit holds.** The architecture's exit names drafts, team publication, export and affordance tests. D49 calls the document type kit and triggers and actions "a phase deliverable", and D171 deferred `event-ack` to phase 7's automations | Exit on milestones A to C. The document type kit and automations are milestone D, specified here and built after the exit, as phase 5's optional step 15 was (D149); this amends D49's and D171's placement. Phase 8 may start once A to C exit, since its consumers need neither | 1, 12, 13 |
| Q2 | **Promotion to native** (D47: "promotion to the native kind is a review step"; architecture section 8: "drafts run sandboxed until a person promotes them") | No promotion in the shell. A worker app stays a worker app for as long as it lives in the workspace; becoming native means `app-export`, a repository, and the deployer listing the built package, since native code is trusted code in the shell's page (D54). The shell never turns code it holds into trusted code | 9.7 |
| Q3 | **What a draft's code is written in.** The agent has no terminal, so nothing compiles | One classic script, ES2023, with JSDoc for types, that calls the runtime's `loam.defineWorkerApp`: no `import`, `export`, TypeScript or JSX. The check parses it as a script. This is what step 0a ran | 3.3, 4.1, 6 |
| Q4 | **Who may approve a version for the team** | A workspace owner other than its publisher. Where the workspace has exactly one owner (a provider workspace with one owner), that owner may approve their own, recorded as such. In `local` mode every person is an owner (phase 3's 7.1, `kernel/src/scope/access.ts:29`), so any other person approves. Never an agent | 9.3 |
| Q5 | **How fast a revocation reaches another open browser** in a hosted deployment. Phase 6's copy refreshes on focus, on `online` and every 60 seconds while visible (its 6.3) | Accept that bound for phase 7: within 60 seconds while visible, at once on focus or reconnect, and at once in the browser that revoked. A browser offline keeps the version it has until it next reaches the server. A push channel is the collaboration service's | 9.5 |
| Q6 | **Which kit components a worker app may render** (section 0's coverage) | 4.4's version 1: the eleven `violet-*` kit elements native apps already load, each with bounded attribute values, plain structure and table tags, and controlled values and focus; then card, tabs, alerts, dialogs and pickers by a minor each; never an element that loads a URL, a file input, or the approval and tool-call cards | 4.4 |
| Q7 | **Rank and cut the jobs.** The jobs below are a draft | Build in the milestones' order: A (build, try, check, discard), B (publish, approve, decline, install, update, revoke, export, import), C (usage, affordance), D (document kit, automations). Cut nothing from A to C | Jobs, 1 |
| Q8 | **Whose activity the usage view shows.** Calls are counted where they run, in one browser or desktop | The caller's own calls, in the active scope, by default; a workspace owner may ask for every person's calls in that profile. Team-wide totals across hosted browsers wait for the collaboration service | 10 |

Not a question: **worker apps' commands are not served over the hosted server's MCP**, as no app's are today (phase 6's section 7); a server-side runtime for workspace apps is a later phase's.

## Jobs and scenarios

Written before the commands, as the [afd skill's jobs-first](../../../../../.claude/skills/afd/references/jobs-first.md) asks; the files are in [`scenarios/`](scenarios/), checked, not run. They need Loam's runner (tag `loam-runner`), with the seed a `seed:<name>` tag names (`kernel/src/scenarios.test.ts:145`), listed in [`scenarios/seeds/`](scenarios/seeds/README.md): `p7-base` (Ada and Ben in one profile, phase 3's local mode, so both are owners) and its overlays. The runner gains one directive, `[person: <id>]` (14.2). The model is the test provider, playing the script a message names. Provider-mode roles (a member refused, a sole owner) are P7-B2's, on a hosted deployment, since `local` mode has none.

| Job | Scenario | Milestone |
| --- | --- | --- |
| When I need a small app and have no repository, I want to describe it to the copilot and get a draft that passes the check | [build-draft-from-description](scenarios/build-draft-from-description.scenario.yaml) | A, `slice` |
| When a draft exists, I want to open it on the console and run its commands against a store of its own | [try-draft-on-console](scenarios/try-draft-on-console.scenario.yaml) | A, `slice` |
| When a draft has a mistake, I want the check to name it and publishing refused until it passes | [check-refuses-broken-draft](scenarios/check-refuses-broken-draft.scenario.yaml) | A, `slice` |
| When a draft is not worth keeping, I want to delete it with its preview; nobody else may delete mine | [discard-draft](scenarios/discard-draft.scenario.yaml) | A |
| When a draft works, I want to publish it to myself as a version with a changelog | [publish-to-self](scenarios/publish-to-self.scenario.yaml) | B, `slice` |
| When an app would help my team, I want another owner to approve it before anyone can install it | [publish-to-team](scenarios/publish-to-team.scenario.yaml) | B, `slice` |
| When an owner has approved a colleague's app, I want to install it myself, and uninstall it keeping my data | [install-team-app](scenarios/install-team-app.scenario.yaml) | B, `slice` |
| When a colleague offers an app I should not approve, I want to decline it with a reason they see | [decline-team-version](scenarios/decline-team-version.scenario.yaml) | B |
| When an approved app turns out to be wrong, I want to revoke the version for everyone | [revoke-team-version](scenarios/revoke-team-version.scenario.yaml) | B |
| When an app I use needs a change, I want a new draft from its version, then the new version in place of the old | [change-published-app](scenarios/change-published-app.scenario.yaml) | B |
| When an app outgrows the builder, I want a package the repository workflow accepts | [export-app-package](scenarios/export-app-package.scenario.yaml) | B |
| When a developer hands me an exported package, I want to carry on in the builder | [import-app-package](scenarios/import-app-package.scenario.yaml) | B |
| When I decide what UI an app needs next, I want to see which commands run and from where | [see-where-commands-run](scenarios/see-where-commands-run.scenario.yaml) | C |
| When an app needs a document type, I want a kit editor and no editor code | [kit-document-editor](scenarios/kit-document-editor.scenario.yaml) | D |
| When one app's event should lead to another app's command, I want an automation that runs as me | [automate-on-event](scenarios/automate-on-event.scenario.yaml) | D |

**Checks run on 2026-12-05** (the skill's commands): `afd scenario validate` passes all fifteen files. `scenarioCoverage`, against the thirty-one commands this phase drafts and section 17's forty-one codes, finds fifteen jobs and 73 steps. **Commands no scenario calls, and what covers them:** `draft-get`, `draft-file-read` and `draft-file-delete`, which the builder's scripted model calls inside `copilot-message-send` (P7-A6); `app-id-claim`, `app-version-offer` and `app-version-files`, the hosted lane's (P7-B2); `app-version-withdraw` (P7-B10); `document-content-get`, `event-ack` and `automation-pause`, which the kit's editors and the automations' executor call (P7-D1, P7-D3, P7-D4). **Codes no scenario asserts as its error, and the test that does:** the check's findings, which a scenario reads as report data (`WORKER_GRANT_REFUSED` in check-refuses-broken-draft) and P7-A7's fixtures cover one each; `DRAFT_TOO_LARGE`, `DRAFT_FILE_NOT_FOUND`, `APP_ID_INVALID` and `APP_HANDLER_FAILED` (P7-A1's units); `DRAFT_NOT_BOUND` (P7-A6); `PREVIEW_GRANT_REFUSED` and `COMMAND_NOT_FOUND` (P7-A10); `APP_CALL_ENDED` (P7-A9); `WORKER_RENDER_REFUSED` and `WORKER_TIMEOUT` (P7-A5); `OWNER_REQUIRED` (P7-B2, a member in a provider deployment); `APP_VERSION_DIGEST` (P7-B5); `APP_ID_SHADOWED` and `APP_OWNER_REQUIRED` (P7-B9); `APP_VERSION_NOT_REVOCABLE` (P7-B10); `AUTOMATION_NOT_FOUND`, `CONFIRMATION_PENDING` and `DOCUMENT_CONTENT_TOO_LARGE` (P7-D1, P7-D4's units). Commands the scenarios call that this phase does not draft are existing ones (`copilot-session-start`, `copilot-message-send`, `app-get`, `document-create`) and the seed apps' own.

**What writing them changed:** `draft-*` for drafts and `app-*` for published apps, not the architecture's `app-create`, `app-draft-write` and `app-preview`, since a draft is not an app until it is published and the CLI's `app-check` and `app-new` already take a directory (P1 2528); `draft-check` returns its report with `success: true` and publishing refuses on it, so the agent reads the findings rather than an error; `draft-command-run`, so the builder can try what it built; `app-uninstall` keeps the app's data; installs follow the latest approved version; `app-version-offer` and `-withdraw`; `draft-import`; `copilot-session-start` gains `agent` and `draft`; `document-content-get` and `-set`, since the shell reads no type's content today (D79).

**Walked** by the two reviewers of `c1951982`, who had not written them. What their walks changed: invalid app ids and existing commands' shapes (`app-get { instance }`, an `ok` outcome, a document record's shape) fixed; a preview's commands bound to its instance; `change-published-app` now finishes its job with a new version in use; `install-team-app` refuses a pending version by its own code; `revoke-team-version` and `install-team-app` start from named overlays; `kit-document-editor` no longer claims collaborative editing; `automate-on-event` crosses two apps. **Declined:** the walkers asked `revoke-team-version` to call from a second running browser; that is P7-B4's, since the runner has one kernel.

**What scenarios cannot show:** that a worker app cannot reach the network, WebRTC, the shell's storage or another app (P7-A3, P7-A4); the ports' bindings (P7-A9); the renderer's refusals (P7-A5); timing and budgets (section 15); a real model choosing well (section 11).

## Terms

| Term | Meaning |
| --- | --- |
| Draft | An app being built: files in the workspace store, owned by one person, never installed. Previewed, checked, published |
| Worker app | An app of manifest kind `worker` (section 3): its handlers and its surface's code run in a dedicated worker; a first-party frame renders its surface from messages |
| Version | One published, immutable state of an app: its packed files, digest, changelog, audience and state |
| Workspace app | An app whose package comes from the workspace store (a version), as against a deployment's app, whose package the deployer lists |
| App owner | The person who published an app id's first version; with the workspace's owners, the only people who may publish its later versions (9.2) |
| Renderer | The first-party code in a worker app's frame that turns the worker's operations into kit elements (4.3) |
| Builder | The shell section where drafts are listed, previewed and published; also the shell's first-party agent (section 8) |

## 0. The spike (step 0a)

A throwaway branch, `t3/loam-p7-spike-0a`, never merged, whose results set 4.2, 4.4 and section 15. It answers, in each engine and webview Loam supports:

| # | Question | Passes when |
| --- | --- | --- |
| M1 | Does a view's opaque inner frame, under today's `INNER_CSP`, reach WebRTC, and is `webrtc 'block'` honoured? | Measured and recorded, not passed or failed; it is the gap D189 answers |
| M2 | Does the copilot frame's own document, under its real policy, reach WebRTC? | Measured and recorded; the copilot's worker is P5-A2's |
| M3 | Is a worker started from `blob:` in a first-party frame under the candidate policy (4.2) cut off? | No `RTCPeerConnection`; `fetch`, XHR, `WebSocket`, `EventSource`, another origin's `importScripts` refused with nothing reaching a listener; none of the shell's storage visible |
| M4 | What do the renderer and the worker API cost, and what do they cover? | Gzip sizes recorded; a coverage table of the first-party views' elements, attributes and APIs, and an own-or-library recommendation |

### Results

Run 2026-12-05 on the throwaway branch `t3/loam-p7-spike-0a` (spike code at `172d8d98` and the WKWebView suite at `496580ef`, its report at `cd6495bb`, never merged), with no model, key or outside network: locally on Windows 11, Playwright 1.65.1's Chromium 159.0.8154.6, Firefox 159.0 and WebKit 27.2, and WebView2 158.0.4370.45 through the desktop suite (`tauri-driver`, `msedgedriver` 158.0.4370.33); on CI, Firefox 159.0 on Linux and WebKit 27.2 on macOS ([run 47508427724](https://github.com/lushly-dev/afd/actions/runs/47508427724)), WebKitGTK 2.52.6 and WebView2 158 ([run 47508424761](https://github.com/lushly-dev/afd/actions/runs/47508424761)).

**What each column ran.** The web engines served the built shell through the browser harness's deployment with the sandbox origin on its own port: a view through the real `proxy.html` and `INNER_CSP`, the copilot frame under `copilotFramePolicy`, and the candidate frame of 4.2 at its own path. The desktop drove the real app over WebDriver, with the candidate policy added to `site.rs` on the branch. **The WebRTC probe** checked `RTCPeerConnection` and `createOffer`, then counted packets at listeners the test owned: STUN binding requests from ICE gathering against a STUN server (on loopback and on the machine's LAN address, since Firefox sends nothing to a loopback server), and ICE connectivity checks sent to a made-up remote peer, whose answer the page fabricated: a channel that needs no server of the author's and no signalling. Each case ran again with `webrtc 'block'` added.

| | Chromium 159 | Firefox 159 | WebKit 27.2, macOS | WebView2 158 | WebKitGTK 2.52.6 | WKWebView, macOS 26.7.2 |
| --- | --- | --- | --- | --- | --- | --- |
| M1: a view reaches a STUN server / a made-up peer | **Yes / yes** (5 / 47 packets) | **Yes / yes** on the LAN address (6 / 5) | **Yes / no** (5 / 0) | **Yes / yes** (5 / 47) | No `RTCPeerConnection` | **Yes / yes** (5 / 55–57) |
| M1: `webrtc 'block'` changes the counts | No; a console error | No | No; a console error | No | n/a | No (5 / 56) |
| M1: a worker under `INNER_CSP` | Refused | Refused | Refused | Refused | Refused | Refused |
| M2: the copilot frame's document reaches a STUN server / a made-up peer | **Yes / yes** | **Yes / yes** on the LAN address | **Yes / no** | **Yes / yes** | No `RTCPeerConnection` | **Yes / yes** (5 / 52–54) |
| M2: its worker has `RTCPeerConnection` | No | No | No | No | No | No |
| M3: the candidate frame's worker: `RTCPeerConnection` | **Absent** | **Absent** | **Absent** | **Absent** | **Absent** | **Absent** |
| M3: `fetch`, XHR, `WebSocket`, `EventSource`, another origin's or a `data:` `importScripts`, `eval` | Refused | Refused | Refused | Refused, and Tauri's IPC URLs | Refused, and Tauri's IPC URLs | Refused, WebTransport and Tauri's IPC URLs too |
| M3: the shell's IndexedDB, Cache Storage, Web Locks, `BroadcastChannel` | None reached | None reached | None reached (an empty cache of its own) | None reached | None reached (an empty cache of its own) | None reached (an empty cache of its own) |
| M3: **anything reached a listener** | **Nothing** | **Nothing** | **Nothing** | **Nothing** | **Nothing** | **Nothing** |
| M4: the prototype renders, round-trips input and clicks, and refuses all 30 hostile operations | Yes | Yes | Yes | Yes | Yes | Yes (input and a programmatic click; no driver for a real one) |

- **M1 and M2 confirm D189's premise and widen it:** a view, and the copilot frame's own document, reach the network over WebRTC in every engine but WebKitGTK, and `webrtc 'block'` is honoured nowhere. Phase 6's P6-D3 probe agreed in the same desktop jobs (`offer` on Windows, `ReferenceError` on Linux), and E2's tripwire passed in the Firefox and WebKit jobs. **So the boundary is the worker, never a frame's document:** no author code may run in the frame, and the renderer may create nothing that runs script, loads a URL or embeds a frame (4.3).
- **M3: the candidate frame's `blob:` worker is a closed box in every engine measured.** It can load scripts only from its frame's own path and start further `blob:` workers, which inherit the policy. A `data:` worker is refused (`worker-src blob:`). Windows' WebKit build has no `RTCPeerConnection` at all, so the macOS column stands for Safari.
- **M4, sizes** (Vite 8 with rolldown, minified, `gzip -9`, the same on every host): the worker API 860 B; the renderer and its allow-list 1,877 B; the eleven `violet-*` elements of `KIT_ELEMENT_NAMES_V1` with FAST 33,455 B; the whole frame (bootstrap, renderer, kit) 36,116 B. A first render took 7 to 22 ms.
- **M4, styles:** FAST adopts each element's styles as constructed sheets, so the kit needs no `style-src`; only a linked theme stylesheet does. Fonts as `data:` faces match D62's amendment.
- **M4, coverage** (a code survey of every first-party app, not a port): no app uses `innerHTML`, canvas, `contenteditable`, drag and drop, layout measurement, observers, the clipboard or `fetch`. Rough shares of each app's surface that the prototype covers now, could cover with 4.4's additions, or cannot: checklist 25/75/0, hello 35/65/0, tally 45/55/0, tasks 45/55/0, notes 30/55/15, health 45/45/10, mail 60/37/3, the Violet app 45/35/20. What cannot: native file inputs and downloads (a host-mediated picker would), notes' reach into `violet-text-area`'s shadow root and its synchronous `pendingSave`, and HTML mail.
- **M4, libraries** (read from their published packages): `@remote-dom/core` 1.12.1 (MIT) costs 17.3 KB gzip in the worker, mostly its DOM polyfill, and its only receiver with a policy, `DOMRemoteReceiver`, is deprecated in 1.12.1 with an opt-in allow-list; `@remote-ui/core` 2.2.8 leaves host properties, `innerHTML` included, unrestricted; `@mcp-ui/client` 7.1.1 dropped remote DOM after 6.1.0; `@ampproject/worker-dom` 0.36.0 fetches its own code, which `connect-src 'none'` refuses. **Loam writes its own** (4.3), borrowing remote-dom's record shape, whole-subtree validation and blocked-name list, with its MIT notice.
- **WKWebView, the desktop app's webview on macOS** (WebKit.framework 21624.5.1.11.3), has no WebDriver, so a suite beside `desktop/test/macos/barrier.test.ts` started the real app, ran the same probes in the built shell, and reported each result through the real `mount_send` stdio transport ([run 47513066466](https://github.com/lushly-dev/afd/actions/runs/47513066466), spike head `cd6495bb`). **It behaves like Chromium, not like Playwright's macOS WebKit,** which understates it: a view and the copilot frame's document reach a STUN server and a made-up peer (55–57 checks), `webrtc 'block'` changes nothing, and the candidate frame's worker reached nothing. A first render took 84 ms once, then 6–7 ms. The policy of 4.2 stands. Not measured there: a real click and the console, for want of a driver.
- **Not measured:** Chromium on Linux; whether a nested `blob:` worker has `RTCPeerConnection` (no dedicated worker does); `navigator.serviceWorker.register` from the worker, which Firefox and WebKit expose there; WebRTC over TURN or TCP. P7-A3 probes the nested worker and the service worker.

## 1. Milestones and the order

| Milestone | Holds | Exit rows |
| --- | --- | --- |
| A, build and try | The `worker` kind (3), the runtime, ports and renderer (4), drafts (5), the shell's check (6), preview and the console as first stage (7), the builder agent (8) | P7-A1 to P7-A10 |
| B, publish | Versions, publishing to self and to the team, approval, decline, withdraw, install, uninstall, revoke, change, export, import (9); the hosted lane (9.6) | P7-B1 to P7-B10 |
| C, measure | The usage view (10); affordance tests (11) | P7-C1 to P7-C3 |
| D, document kit and automations | The kit's editors (12); events, actions and automations (13). Off the exit if Q1 is answered as recommended | P7-D1 to P7-D5 |

Phase 7 exits when A, B and C pass, in the local criterion (the desktop and a static browser deployment, phase 3's local mode with two people) and the hosted criterion (a hosted `provider` deployment, people in two browsers, with an owner, a second owner and a member), as phases 3 and 5 split theirs. Steps are in [section 19](#19-steps).

## 2. Units and repository placement

| Unit | Change |
| --- | --- |
| `@lushly-dev/loam-manifest` | `app-manifest.v5.json`: kind `worker`, `worker.entry`, `ui.surfaces.<slot>.render = "remote"`; `ui.documents[].editor.kit` (milestone D); `events[]` and `commands[].action` (milestone D). Readers keep v1 to v4. `kindOf` and `TRUST_LINES_V1` gain `worker` |
| `@lushly-dev/loam-kernel` | `KernelInterface` (`kernel.ts:93`) gains `view` and `automation`; drafts, versions and installs (5, 9); the workspace package source and admitting an app at runtime (9.5); the worker app host and its ports (4.1); `app-usage` (10); automations (13). The check is injected through a host port (6), so the kernel does not depend on `loam-cli` |
| `@lushly-dev/loam-sdk` | A new entry, `@lushly-dev/loam-sdk/worker`, built as a classic script, `runtime.js`: the global `loam` with `defineWorkerApp`, `success`, `failure`, the handler context over a port, and the tree API (4.3). Size-budgeted (15) |
| `@lushly-dev/loam-chrome` | The builder section; `loam-worker-surface`, which hosts a worker app's frame; the approval card; the usage view in the console |
| `@lushly-dev/loam-cli` | `check` gains kind `worker`; the existing Node-free entry `@lushly-dev/loam-cli/check` gains `checkPackedApp(files, options)`, which reads `app-manifest.json` and never TOML (6) |
| `@lushly-dev/loam-web`, `loam-desktop`, `loam-host` | Serve the worker frame at `/sandbox/worker/` on the sandbox origin under 4.2's header policy; the desktop's `site.rs` mirrors it. `loam-host` serves the hosted lane's commands (9.6) |
| `@lushly-dev/loam-testing` | `[person: <id>]`; the `p7-base` seed and overlays; `gradeAffordances` (11) |
| `skills/` | `loam-sdk` (#888), the SDK skill, and `loam-builder`, the builder's own; both declared in `skills/exports.json` |
| `@lushly-dev/afd-testing` | Nothing. Affordance grading is Loam's: AFD's surface checks stay model-free by design ([semantic quality spec](../../../../../docs/features/complete/semantic-quality-validation/semantic-quality-validation.spec.md)) |

## 3. The `worker` kind

### 3.1 Why a kind, not a provenance rule

D189 says a view whose author is not the deployer runs in a worker. The kernel cannot know who wrote a package, but it knows where the package came from. So the rule is structural: **the workspace store admits only kind `worker`**, and a worker app runs the same way wherever it comes from, so a deployer may also list an exported worker package. A deployment's `view` apps keep D185's frame. A draft can never be `native`, `view` or `mounted`: `draft-check` refuses another kind (`DRAFT_KIND_INVALID`), `draft-publish` refuses an unchecked draft, and the server's `app-version-offer` runs the check again (9.6). A worker app's `AppDetail.trust` is `'sandboxed'`.

### 3.2 The manifest, version 5

The packed manifest is JSON, as every kind's (D59), and a builder writes `app-manifest.json` directly (P1 306); `loam-app.toml` appears only in an export (9.8). A draft's starter, complete:

```json
{
  "manifest_version": 5,
  "protocol": 1,
  "afd_contract": "1.0",
  "plugin": {
    "id": "readinglog",
    "title": "Reading log",
    "version": "0.1.0",
    "description": "Books to read and books read.",
    "kind": "worker",
    "domains": ["readinglog"]
  },
  "worker": { "entry": "app.js" },
  "grants": [{ "name": "store", "reason": "Keeps the list of books." }],
  "commands": [
    {
      "name": "readinglog-hello",
      "title": "Say hello",
      "description": "Say hello from the Reading log app.",
      "category": "readinglog",
      "effects": ["inspect"],
      "input_schema": { "type": "object", "properties": {}, "additionalProperties": false }
    }
  ],
  "ui": { "surfaces": { "main": { "render": "remote" } } }
}
```

- **The app id** follows the plugin rule, `^[a-z][a-z0-9]{0,31}$` (`spec/plugin-manifest.core.v2.json`): lowercase letters and digits, starting with a letter. `draft-create` derives it from the title by lowercasing and dropping every other character, truncated to 32; when that leaves nothing valid, or the result is reserved or taken (9.3), it refuses with `APP_ID_INVALID` or `APP_ID_TAKEN`, suggesting an explicit `app`. `draft`, `builder`, `automation`, `shell` and `preview` are reserved (`APP_ID_INVALID`); a deployment app's id is taken (`APP_ID_TAKEN`).
- `worker.entry` is one file ending `.js`, the only code file. `render = "remote"` is the only surface form for kind `worker` (never `element`), and a worker app has **at most one surface** in version 1; its commands are declared as any kind's.
- A worker app may declare commands, grants from `GRANT_CATALOG_V1` (`manifest/src/catalogs.ts:158-170`): `store`, `clock`, `random`, `settings`, `projects`, `documents`, `events` and `calls`, settings, experiments, `agents[]` (phase 5's specialists, with its own commands as tools), `skills[]` and, in milestone D, document types with kit editors, events and actions. It may not declare `ui.resources`, `view`, `native`, a document `editor.element` or `editor.resource`, or the `http`, `secrets` or `collaboration` grant: `WORKER_GRANT_REFUSED`, required or optional, since none can be honoured outside the worker's closed box (6).
- Size limits: each file at most 64 KiB (it must fit one `draft-file-write` inside phase 4's `inputBytes` of 256 KiB with its JSON envelope), the packed files at most 256 KiB, at most 32 files (section 15).

### 3.3 The code (Q3)

The entry is a **classic script**, never a module: the frame's bootstrap starts the worker from a `blob:` that runs `importScripts('<sandbox>/sandbox/worker/runtime.js')` and then the entry's text exactly as written, so the global `loam` is defined before the app's code runs. This is what step 0a ran. The check parses the entry as an ES2023 script, so `import` and `export` fail its parse (`DRAFT_ENTRY_PARSE`, naming `loam.defineWorkerApp` as the fix); the version's digest covers the entry as written, and an exported starter runs unchanged through preview, a self install, a team install and a deployer's listing (P7-B7).

```js
// app.js once the builder has declared `readinglog-add` in the manifest: a classic script.
loam.defineWorkerApp({
	handlers: {
		/** @param {{ title?: string }} input */
		'readinglog-add': async (input, ctx) => {
			const id = `book/${input.title ?? 'Untitled'}`;
			await ctx.store.put(id, { title: input.title ?? 'Untitled', done: false });
			return loam.success({ id }, { reasoning: `Added ${input.title ?? 'Untitled'}` });
		},
	},
	surfaces: {
		main(view, ctx) {
			view.render(({ el }) => el('violet-button', { appearance: 'accent' }, ['Add a book'], { click: 'add' }));
			view.on('add', async () => {
				const result = await ctx.client.call('readinglog-add', { title: 'Untitled' });
				if (!result.success) view.status(result.error.message);
			});
		},
	},
});
```

The starter's `app.js` answers its one command and renders its title:

```js
loam.defineWorkerApp({
	handlers: {
		'readinglog-hello': () => loam.success({ message: 'Hello from Reading log.' }),
	},
	surfaces: {
		main(view) {
			view.render(({ el }) => el('p', {}, ['Reading log']));
		},
	},
});
```

The interfaces, in `@lushly-dev/loam-sdk/worker`'s types (for JSDoc):

- **A handler** is `(input, ctx: WorkerCallContextV1) => CommandResult | Promise<CommandResult>`, as `AppCommandHandlerV1` requires; `loam.success(data, extras?)` and `loam.failure(code, message, suggestion?)` build one. A handler that returns anything else, or throws, answers `{ success: false, error: { code: 'APP_HANDLER_FAILED', ... } }`, a new code (section 17); a thrown message is passed on, its stack is not.
- **`WorkerCallContextV1`** is the handler-call context of phase 1's 6.3 (`traceId`, `now`, `randomSeed`, `config`, `grants`), carried in the call message. `ctx.now()` and `ctx.random()` need the `clock` and `random` grants, as for any kind, are **synchronous** and read that message (the clock is the call's, not the worker's); `ctx.config` is the app's settings, under `settings`. `ctx.store`, `ctx.documents`, `ctx.events` and `ctx.client.call` are asynchronous: each is a message on the call's own port (4.1), answered by the kernel with a `CommandResult` or the grant's refusal.
- **A surface** is `(view, ctx: WorkerSurfaceContextV1) => void`. `view.render(fn)` replaces the surface's tree by diffing; `view.on(name, fn)` handles a named event; `ctx.client.call` calls the app's own commands (and, through `calls`, others'), through the surface port under the surface's scope and read-only mode (D83).

## 4. The runtime and the renderer

### 4.1 Where a worker app runs, and its ports

One frame and one worker per loaded worker app, created by the chrome's `loam-worker-surface` when the app is first needed, kept while it is installed and the shell is open:

1. The frame is `/sandbox/worker/frame.html` on the deployment's sandbox origin, with `sandbox="allow-scripts"` and no `allow-same-origin`, so it has an opaque origin, as the copilot's (phase 5's 3.2). It is first-party: only the shell's built files run in it.
2. The frame receives the app's entry as text over its host port from the kernel (never by URL) and starts it as a `blob:` worker (3.3). The worker has no DOM.
3. The trusted end creates each port as a `MessageChannel` and transfers one end; a port's identity, never a field in a message, says what it is for. Every message is checked against its port's schema; one with an unknown key or kind is dropped and journaled as `worker-port-refuse`.

| Port | Between | Carries |
| --- | --- | --- |
| Handler | kernel ↔ worker, one per worker | `call { command, input, context }`, transferring a **call port**; nothing else |
| Call | kernel ↔ worker, one per call | The worker's context operations for that call, and its `CommandResult`; closed by the kernel when the call ends |
| Surface | kernel ↔ worker, one per surface | That surface's command calls, each `{ opId, command, input }`; closed when the surface is torn down |
| Tree | worker ↔ frame, one per surface | Render batches out; events in (4.3) |
| Host | shell ↔ frame | The entry, size, theme tokens, focus, teardown |

**The bindings, enforced on the kernel's end, never trusted from the worker:**

- **A context operation is served only for a live call, on that call's own port.** The kernel closes a call port at the call's result, its 30-second timeout, its cancellation, a person or scope change, the app's uninstall, or its version's revocation, whichever is first; a message the kernel finds on a closed or unknown port is refused (`APP_CALL_ENDED`), journaled, and writes nothing. Every operation on a call port runs under **that call's** scope, actor, grants and `readOnly`, so code holding one call's port cannot borrow another call's context through it. Code in one worker may still hold several live call ports at once; what binds is that each operation runs as the call whose port carries it, never as a newer or wider one.
- **A surface call is bound to its surface by its port**, as D83 gives each view its own port: the kernel records the surface's scope and `readOnly` when it creates the surface and its port, and serves every call on that port under those, through the same path a view's handler calls take (`apps/index.ts:189-199`). A read-only surface's call to a mutating command is refused with phase 1's read-only refusal, and no message names another surface. The port is closed when the surface is torn down, the person or scope changes, or the version is withdrawn.
- **Timeouts and teardown.** A call over 30 seconds answers `WORKER_TIMEOUT` and the worker is terminated and restarted, which closes every port it held. A person change, an uninstall, or a revocation recorded **in this kernel** terminates the worker; its calls in flight answer `APP_VERSION_REVOKED` (or the person-change refusal) and write nothing more. A revocation learned from the server's copy stops new calls only, and running calls finish (9.5).

P7-A9 tests each binding: a context write sent after its call returned, after a timeout and after a person change writes nothing; an operation on one call's port runs with that call's scope and `readOnly` while another call is live; a read-only surface's port cannot mutate, and nothing sent on it reaches another surface.

A draft's preview uses the same host, bound to its preview instance (7.1).

### 4.2 The frame's policy

**As measured by step 0a's M3,** served as a header on every file under `/sandbox/worker/`, as `copilotFramePolicy` is for its path (`deployment/src/frame-policy.ts:24-27`), from a new `workerFramePolicy` beside it and its mirror in `desktop/src-tauri/src/site.rs`:

```
default-src 'none'; script-src <sandbox>/sandbox/worker/; worker-src blob:; connect-src 'none'; font-src data:; frame-ancestors <shell>
```

- **No `style-src`.** The kit adopts its styles as constructed sheets; the frame's bootstrap adopts the theme the same way, as the shell does (`chrome/src/theme.ts:32-38`), instead of linking it. No `'unsafe-inline'`, `'unsafe-eval'`, `img-src`, `media-src` or `frame-src`, ever: with the renderer's no-URL rule, they keep a beacon out.
- `script-src` names the path, never `'self'`, which matches nothing in an opaque-origin document on WebKitGTK (phase 5's S1).
- `worker-src blob:` admits only the frame's own worker. A `blob:` worker inherits the frame's policy, so its `connect-src 'none'` refuses `fetch`, XHR, `WebSocket` and `EventSource`, and `script-src` refuses another origin's `importScripts`.
- The frame's own document has WebRTC in every engine but WebKitGTK (section 0's M2), so it runs only first-party code; the app's code runs only in the worker, which has no `RTCPeerConnection` (M3). A test asserts that the entry's code never runs in the frame (P7-A3).
- `webrtc 'block'` is left out, as D185 records, until an engine honours it; E2's tripwire case says when.

### 4.3 The tree and the renderer

**Loam's own, as step 0a's M4 recommends.** The worker API (`el(tag, props, children, events)` and a surface root, no `document`) diffs each render into operations; the frame validates each batch whole and then applies it. The records take `@remote-dom/core`'s shape, so a later switch stays possible, and carry data only, never HTML. **This is the normative wire;** 4.4's table is the normative allow-list, and tests read both from the SDK's exports.

```ts
/** Records on the tree port, worker → frame, applied in order. Node ids are the worker's, unique per surface. */
export type WorkerOpV1 =
	| { op: 'create'; id: number; tag: KitTagV1 }                         // a tag in 4.4's table
	| { op: 'text'; id: number; value: string }                          // a text node, set with createTextNode
	| { op: 'insert'; parent: number | 0; id: number; before?: number }  // 0 is the surface's root
	| { op: 'remove'; id: number }
	| { op: 'set'; id: number; name: string; value: string | number | boolean | null }  // a name and value 4.4 allows for the tag
	| { op: 'listen'; id: number; event: WorkerEventTypeV1 }             // an event 4.4 allows for the tag
	| { op: 'call'; id: number; method: 'focus' | 'setSelectionRange'; args?: [number, number] };
export interface WorkerRenderV1 { kind: 'ops'; surface: string; seq: number; ops: WorkerOpV1[] }
export type WorkerEventTypeV1 = 'click' | 'input' | 'change' | 'keydown' | 'focus' | 'blur' | 'submit';

/** Frame → worker: an event, with only these fields copied from it. */
export interface WorkerEventV1 {
	kind: 'event'; surface: string; id: number; type: WorkerEventTypeV1;
	value?: string; checked?: boolean; key?: string; selectionStart?: number; selectionEnd?: number;
}
/** Frame → worker: the renderer refused a batch; the worker resends the whole tree. */
export interface WorkerResyncV1 { kind: 'resync'; surface: string; after: number }
```

The renderer:

- creates only the tags in 4.4's table, and never one that runs script, loads a URL or embeds a frame;
- sets only the names 4.4 lists for that tag, each value checked against its type there; never `on*`, `style`, `id` (ids are scoped by the renderer), `href`, `src`, `srcdoc`, `action`, `formaction` or any URL;
- answers each `listen` record with a listener that posts `WorkerEventV1`, copying only its listed fields, never the event object;
- never uses `innerHTML`, `insertAdjacentHTML` or `document.write`; text is `textContent`;
- refuses a batch whole if any record in it is refused, a cycle is made, an id is reused, the root is removed, or 4.5's limits are passed; it then keeps the last good tree with an error line (`WORKER_RENDER_REFUSED`, journaled once a second at most), and remote-dom's blocked-name list and `on*` guard are kept as a second check.

**Order and backpressure.** Batches carry a `seq` and are applied strictly in order; none is dropped or coalesced. Over 4.5's rate, the worker runtime holds its next batches and concatenates them, in order, into one message when the window allows; a concatenated batch over the size limit is replaced by a full-tree batch (`remove` of the root's children, then the tree). After a refused batch the frame sends `WorkerResyncV1` and the runtime answers with a full-tree batch. P7-A5 asserts that after a burst of 1,000 renders, and after a refused batch, the rendered tree equals the worker's last requested tree.

Libraries were measured and declined (section 0's M4): the worker side would cost 17 KB rather than 0.9 KB, and none gives a closed list per tag with events as plain messages and no URLs.

### 4.4 The allow-list (Q6)

A versioned table in `@lushly-dev/loam-sdk/worker` (`WORKER_ALLOW_LIST_V1`), one entry per tag: its names, each with a value type, its events and its methods. Value types are closed: an enum of strings, a boolean, a number with a range, or a string with a maximum length. **No value type is a URL**, and no string is ever parsed as one. An element joins by a minor of the SDK, with its entry read from its `violet-elements` source and a test inside the component (P7-A5).

**Version 1:**

| Tags | Names and value types (abridged here; the table is normative) | Events | Methods |
| --- | --- | --- | --- |
| `violet-button` | `appearance` enum (its declared values), `disabled` boolean, `type` `'button' \| 'submit'` | click | focus |
| `violet-text-field` | `type` enum `text`, `search`, `email`, `url`, `password`, `tel`, `number`, `date` (the element's `VioletTextFieldType`; the element forwards any string to its native input, so the list is what refuses `file`); `value`, `label`, `placeholder` strings ≤ 4,096 / 256 / 256; `min`, `max`, `step` strings ≤ 32; `required`, `disabled`, `readonly` booleans | input, change, keydown, focus, blur | focus, setSelectionRange |
| `violet-text-area` | `value` string ≤ 65,536; `label`, `placeholder`; `rows` 1–50; booleans as above | input, change, keydown | focus, setSelectionRange |
| The other eight `violet-*` of `KIT_ELEMENT_NAMES_V1` (`sdk/src/index.ts:801-816`): `violet-badge`, `violet-checkbox`, `violet-divider`, `violet-empty-state`, `violet-icon` (its `name` an enum of the kit's icon set, never a URL), `violet-option`, `violet-select`, `violet-switch` | Each element's declared attributes, typed as above; step 1 writes them into the table from each element's source, and the table, not the spike, is what tests read | change, click | focus |
| Text, structure and table tags: `div`, `span`, `p`, `h1` to `h4`, `ul`, `ol`, `li`, `dl`, `dt`, `dd`, `section`, `header`, `footer`, `nav`, `label`, `strong`, `em`, `code`, `pre`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `form` (no `action`) | `slot`, `title` (≤ 256), `dir` enum, `role` from a fixed set, `aria-label`, `aria-description` (≤ 256), `aria-live` enum, `tabindex` 0 or -1; `for` and `aria-labelledby`, `aria-describedby` naming the surface's own keys, scoped by the renderer | click, submit (on `form`) | focus |

`loam-list` and `loam-status-item` join once their attributes are listed; `loam-embed`, which nests another app, never does.

**Next, by a minor each, as drafts need them:** `violet-card`, `violet-tabs`, `violet-alert`, `violet-toast`, `violet-dialog` and `violet-confirm-dialog`, `violet-radio-group`, the date and time pickers, `violet-progress`, `violet-spinner`, `violet-text`, `violet-pagination`; host-mediated file import and export, as commands; and a declarative subset of `violet-data-grid`, whose `columns` carry functions today (milestone D). **Never:** an element with a `src` or `href` (`violet-image`, `violet-persona`'s `src`, `violet-breadcrumb-item`, `violet-message-media`, `violet-source-citation`), `violet-file-upload` or any `type` that makes a file input, the grid's attachment and persona cells, the approval and tool-call cards, which could imitate the shell's agent approvals, and `violet-theme`; nor the ten elements that bind a `style` attribute, until a reviewed amendment says how.

### 4.5 Limits (#710, for worker apps)

| Limit | Value | When exceeded |
| --- | --- | --- |
| A tree message | 256 KiB | Replaced by a full-tree batch; a full tree over it is `WORKER_RENDER_REFUSED` |
| Nodes in one tree | 5,000 | `WORKER_RENDER_REFUSED` |
| Render messages | 60 a second, per surface | Held and concatenated in order (4.3), never dropped |
| Surface calls | Phase 1's per-view rate | `app-limit-refuse` |
| A worker's store | The `store` grant's `storeBytes` | Phase 2's refusal |
| A handler call | 30 s | `WORKER_TIMEOUT`, and the worker is restarted |

## 5. Drafts

### 5.1 The record

```ts
/** A draft (5.1). Table `draft`; workspace-level, owned by one person; never readable by another. */
export interface DraftV1 {
	id: `drf_${string}`;
	workspace: string;
	owner: string;                          // the person; drafts are never shared in phase 7
	app: string;                            // the app id the draft publishes (3.2, 9.3)
	title: string;
	from?: { app: string; version: string };// a draft started from a version (9.7) or an imported package (9.8)
	files: Record<string, { content: string; bytes: number; digest: string }>;
	state: 'editing' | 'checked';           // `checked` while the last check passed and no file changed since
	check?: { at: string; digest: string; ok: boolean; refusals: Finding[]; warnings: Finding[] }   // the CLI's `Finding`;
	actor: ActorV1; createdAt: string; updatedAt: string;
}

/** `draft-list`'s rows. */
export interface DraftSummaryV1 {
	id: string; app: string; title: string; state: DraftV1['state'];
	files: number; bytes: number; check?: { at: string; ok: boolean; refusals: number; warnings: number };
	from?: DraftV1['from']; updatedAt: string;
}
```

`digest` on the check is the SHA-256 of the files' canonical listing when it ran; `draft-publish` compares it with the current files, so a stale check is refused (`DRAFT_CHECK_STALE`). The manifest's `plugin.id` must equal the draft's `app`; changing it is a check refusal (`DRAFT_APP_MISMATCH`), so an id is fixed once a draft exists.

### 5.2 The commands

All are shell commands in the `builder` category, local to the browser or desktop that holds the draft. "Agent" is the agent interface's default under the autonomy policy (D41).

| Command | Input | Result | Refusals | Agent default |
| --- | --- | --- | --- | --- |
| `draft-create` | `{ title?, app?, from?: { app, version } }`: `title` is required without `from`, and with it defaults to the version's | `{ draft: DraftV1 }` with the starter of 3.2 (or the version's files, with `plugin.version` raised by a patch) | `APP_ID_INVALID`, `APP_ID_TAKEN`, `APP_VERSION_NOT_FOUND`, `APP_OWNER_REQUIRED` | act |
| `draft-list` | `{}` | `{ drafts: DraftSummaryV1[] }`, the caller's only | | act |
| `draft-get` | `{ draft }` | `{ draft: DraftV1 }` without file contents | `DRAFT_NOT_FOUND` | act |
| `draft-file-read` | `{ draft, path }` | `{ path, content, digest }` | `DRAFT_NOT_FOUND`, `DRAFT_PATH_INVALID`, `DRAFT_FILE_NOT_FOUND` | act |
| `draft-file-write` | `{ draft, path, content }` | `{ path, bytes, digest }`; the draft returns to `editing` | `DRAFT_NOT_FOUND`, `DRAFT_PATH_INVALID`, `DRAFT_TOO_LARGE` | act |
| `draft-file-delete` | `{ draft, path }` | `{ path }` | `DRAFT_NOT_FOUND`, `DRAFT_PATH_INVALID`, `DRAFT_FILE_NOT_FOUND` | act |
| `draft-check` | `{ draft }` | the CLI's `AppCheckReport` (section 6), `success: true` whatever its findings; the draft becomes `checked` when `ok` | `DRAFT_NOT_FOUND` | act |
| `draft-preview` | `{ draft }` | `{ preview: { instance: 'preview~<draft>', surface: 'console' } }` (7.1); runs the check first when the draft is not `checked` | `DRAFT_NOT_FOUND`, `DRAFT_CHECK_FAILED` | act |
| `draft-command-run` | `{ draft, command, input }` | The command's `CommandResult`, run on the draft's preview instance (7.1) | `DRAFT_NOT_FOUND`, `DRAFT_CHECK_FAILED`, `COMMAND_NOT_FOUND` | act |
| `draft-import` | `{ package: { files } }`, an exported package's files (9.8) | `{ draft: DraftV1 }` | `DRAFT_KIND_INVALID`, `DRAFT_TOO_LARGE`, `APP_ID_TAKEN`, `APP_OWNER_REQUIRED` | ask |
| `draft-delete` | `{ draft }` | `{ deleted }`, with its preview and preview store | `DRAFT_NOT_FOUND` | ask |
| `draft-publish` | `{ draft, audience: 'self' \| 'team', changelog }` | `{ version: AppVersionSummaryV1 }` (9.2) | `DRAFT_CHECK_FAILED`, `DRAFT_CHECK_STALE`, `APP_VERSION_EXISTS`, `APP_ID_TAKEN`, `APP_OWNER_REQUIRED`, `HUMAN_REQUIRED` (9.6) | ask |

- **Paths:** relative, `/`-separated, matching `^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$`, at most 128 characters, ending in `.json`, `.js`, `.md` or `.txt`; anything else, `..` included, is `DRAFT_PATH_INVALID` before anything is written. `app-manifest.json` and the entry cannot be deleted.
- **Another person's draft** is `DRAFT_NOT_FOUND`, naming nothing, in every command; an owner sees no one else's drafts.
- **Journaling and replay:** AFD's journal records a call's input, so a `draft-file-write`'s content is in its journal entry, which is what replay reads; the draft record holds only the current files. Reads (`draft-get`, `draft-file-read`) are journaled with their result's content replaced by its digest, through the journal's `redact` (`spec/journal.md`), as secret-bearing commands are. A journal entry is the person's own, like the draft, and goes with the journal's retention; replay after retention restores the files the record holds now and says so. The 64 KiB file limit keeps one entry inside `inputBytes`.

## 6. Checking in the shell

`draft-check` calls a **check port** the host injects into the kernel (as phase 1 injects `validateCommandSurface`, P1 2574), so the kernel takes no dependency on `loam-cli`. Browser and desktop hosts implement it with **`checkPackedApp(files, { surface, now })`**, a new function in the existing Node-free entry `@lushly-dev/loam-cli/check`, which the host's bundle (`loam-web`'s, and the desktop's, which is the same) loads as a chunk of its own when a draft is first checked. It reads `app-manifest.json` through the manifest's JSON reader (never `parseManifestToml`, which `checkApp` always calls, `cli/src/check.ts:217-238`), runs the same rules as `checkApp` but the token lint (a worker app writes no CSS: the renderer styles from the kit), and returns the same `AppCheckReport` (`check.ts:120-131`, with `Finding` and `Trust` at 18-28), whose `kind` gains `'worker'`, `trust` included as the object `{ code, line, notices }`, with `TRUST_LINES_V1`'s new `worker` line. `loam app check` on a directory with kind `worker` packs it and runs the same function, so **one fixture set** of valid and invalid packages, run through both, must give equal reports (P7-A7).

Rules added for kind `worker`:

| Code | Refuses |
| --- | --- |
| `DRAFT_KIND_INVALID` | A kind other than `worker` |
| `DRAFT_APP_MISMATCH` | `plugin.id` other than the draft's `app` (drafts only) |
| `DRAFT_ENTRY_PARSE` | An entry that does not parse as an ES2023 script (Acorn, in the `late` chunk), `import` and `export` included |
| `DRAFT_ENTRY_INCOMPLETE` | No top-level `loam.defineWorkerApp({...})` call with an object literal |
| `DRAFT_HANDLER_MISSING` | A declared command with no handler in that literal, or a handler for an undeclared command |
| `WORKER_GRANT_REFUSED` | An `http`, `secrets` or `collaboration` grant, required or optional (the reader's existing `GRANT_UNAVAILABLE`, `loam-rules.ts:296-306`, covers only required unserved grants, and a worker app may have none of these) |
| `WORKER_SURFACE_INVALID` | A surface whose `render` is not `"remote"`, more than one surface, or `ui.resources`, `view`, `native`, a document `editor.element` or `editor.resource` |

`importScripts`, `eval` and `Function` named in the source are warnings only: the policy refuses them anyway.

## 7. Preview and the console as first stage

### 7.1 The preview

`draft-preview` admits the draft as an app instance `preview~<draft id>`, visible only to its owner. **Its commands are registered on that instance only:** never in the palette's or the agent's registries, never in `app-list`, never callable by another app (`calls` refuses it) or over MCP. They are called by instance: the console calls them by its instance, and `draft-command-run` routes to the draft's preview instance, so a published version or a second draft with the same app id and command names is never reached.

**Its grants are narrowed:** a store table of its own (`app-preview~<draft id>`) that `draft-delete` drops; settings at the manifest's defaults; `calls`, `documents`, `projects` and `events` refused with `PREVIEW_GRANT_REFUSED`, so trying a draft changes nothing outside it. The preview opens on the console: the draft's commands, forms from their input schemas, results, and the journal of calls (D48), and beside them its surface, rendered as 4.3 says. Writing a file marks the preview stale; it reloads only after a passing check, and otherwise keeps the last good worker with a line naming the refusals.

### 7.2 The builder section

A shell section, `/<workspace>/~/builder`: the person's drafts with their state and last check, and their published versions with their audience and state. **New → App** asks for a title, runs `draft-create`, and opens the draft there with a copilot session bound to it (8.1). Owners also see the versions waiting for approval (9.4).

## 8. The builder agent

### 8.1 What it is

**A first-party agent of the shell's own, `shell/builder`, not an agent pack's specialist.** Phase 5's packs are the deployer's (its 9.6 and T42): a pack id may not be a shell domain, and a pack specialist's tools must be installed apps' commands (`PACK_INVALID`), while the builder's are shell commands. So this phase **amends phase 5** to add one more kind of agent beside the copilot's general agent and packs' specialists: a **shell agent**, declared in the kernel's code (never by a manifest or pack, never installable or removable), with a fixed tool list of shell commands. It is reachable two ways: as a session's primary agent, and as the delegation tool `delegate__shell__builder` (under the tool-name rule `^[a-zA-Z0-9_-]{1,64}$`), which phase 5's delegation path treats as it treats a specialist. Its tools are `draft-*` but `draft-delete`, `draft-import` and `draft-publish`; `app-get`, `app-command-list`, `app-version-list` and `app-usage-get`. It has no terminal, file system, network or other app's commands (architecture section 8). **Its tool subset is enforced by the trusted host,** as phase 5 enforces a specialist's (P5 9.5): a call outside it is refused before dispatch, whatever the model asks.

**Binding a session.** `copilot-session-start` gains two optional inputs, `{ title?, agent?: 'shell/builder', draft? }`. With `agent`, the session's primary agent is the builder; with `draft`, every builder tool call that takes a `draft` is refused unless it names that draft (`DRAFT_NOT_BOUND`), so a session cannot wander into another of the person's drafts. New → App starts the session with both. In another session the copilot may delegate to it, unbound.

### 8.2 Its skills

`loam-sdk` (the worker API, the manifest, the check's codes) and `loam-builder` (the kit in its worker-app subset, with `loam-design`'s rules), which the shell bundles and gives to the builder's prompt itself, as the shell agent's own; the pack skill path (`late/packs.ts`'s `skillsFor`, which gives every enabled deployer pack's skills) is unchanged. An app's own `skills[]` reach no agent in phase 7: that is R2's own amendment. A test asserts that the builder's prompt carries exactly the shell's two skills.

### 8.3 Autonomy

Its writes run at `act` by default on the bound draft, since nothing leaves the draft; it cannot publish (a person does, through `draft-publish` at `ask`), and team publication waits for an owner (9.4). Everything it does is journaled with both the agent and the person (architecture section 8).

## 9. Publishing, versions and installs

### 9.1 States and transitions

A version is immutable but for its state. A change is a new draft (`from`) and a new version number.

| From | Command | To | Who |
| --- | --- | --- | --- |
| (none) | `draft-publish { audience: 'self' }` | `published`, installed for the publisher | The draft's owner who may publish the app id (9.3) |
| (none) | `draft-publish { audience: 'team' }`, which in a hosted deployment calls the server's `app-version-offer` (9.6) | `pending` | The same |
| `pending` | `app-version-approve` | `approved` | A human owner, not the publisher, but Q4's sole owner |
| `pending` | `app-version-decline` | `declined` | A human owner |
| `pending` | `app-version-withdraw` | `withdrawn` | The publisher |
| `approved` or `published` | `app-version-revoke` | `revoked` | A human owner; or the publisher of a `self` version |

Every other transition is refused: `APP_VERSION_NOT_PENDING` for a decision on a non-pending version, `APP_VERSION_NOT_REVOCABLE` for a revoke from `pending`, `declined`, `withdrawn` or `revoked`. **Each transition is one atomic compare-and-set on the version's state**, so of two competing decisions exactly one succeeds and the other gets the refusal for the state it finds; an install racing a revoke either completes before it (and is then withdrawn with everyone's) or is refused (`APP_VERSION_REVOKED`).

### 9.2 The records

```ts
/** One published version (9.2). Table `app-version`. Immutable but for its state and decision fields. */
export interface AppVersionV1 {
	app: string; version: string;           // semver from the manifest; (app, version) is unique in the workspace
	digest: `sha256:${string}`;             // of the packed files' canonical listing
	files: Record<string, string>;          // the packed package: app-manifest.json and the entry
	changelog: string;                      // at most 4 KiB
	audience: 'self' | 'team';
	state: 'published' | 'pending' | 'approved' | 'declined' | 'withdrawn' | 'revoked';
	publishedBy: string; publishedAt: string;
	approvedBy?: string; approvedAt?: string; selfApproved?: true;   // Q4's sole owner
	declinedBy?: string; declinedAt?: string; declineReason?: string;
	withdrawnAt?: string;
	revokedBy?: string; revokedAt?: string; revokeReason?: string;
	check: { ok: true; digest: string; at: string; by: 'browser' | 'server' };
}

/** What lists and decisions return. */
export interface AppVersionSummaryV1 {
	app: string; version: string; digest: string; audience: AppVersionV1['audience']; state: AppVersionV1['state'];
	publishedBy: string; publishedAt: string; changelog: string;
	grants: string[]; commands: string[]; specialists: string[];
	check: { ok: true; at: string };
	decision?: { by: string; at: string; reason?: string; kind: 'approved' | 'declined' | 'withdrawn' | 'revoked' };
	installed: boolean;                     // installed by the caller
}

/** A person's install (9.5). Table `app-install`. One per person and app. */
export interface AppInstallV1 { person: string; app: string; version: string; audience: 'self' | 'team'; installedAt: string }
```

### 9.3 Who owns an app id

- **The first publisher of an app id owns it** in the workspace, whatever the audience, recorded in `app-owner` (`{ app, owner, since }`). Later versions of that id may be published only by the app owner or a workspace owner (`APP_OWNER_REQUIRED`). `draft-create { from }` names a version, so it is refused with `APP_VERSION_NOT_FOUND` for a version the caller cannot see (another person's self version) and with `APP_OWNER_REQUIRED` for a team version of an id they do not own; `draft-import` of an id another person holds is `APP_OWNER_REQUIRED` when the id has a team version the caller can see, and otherwise `APP_ID_TAKEN`, so a private self version is never revealed. A person who wants their own variant starts a draft with another id.
- **Uniqueness:** one namespace per workspace for every app id, self, team and the deployment's. A taken id answers `APP_ID_TAKEN` and names nothing else, so another person's private self version reveals only that its id is in use. A version number is unique per app across both audiences.
- **Where it is decided.** Locally, in the workspace store; in a hosted `provider` deployment, on the server, which holds `app-owner` for every audience: a browser's self publish first calls the server's `app-id-claim { app, version }`, which records the owner (on an id's first claim) and the version number, or refuses, idempotently for the same person and number, before the browser writes its self version, so a self and a team version can never share a number; `app-version-offer` checks the same table. So both are atomic in the one store that holds the namespace, and nothing depends on a stale copy. `draft-create`'s check against the browser's copy is early advice only.
- **A deployment app wins:** if a deployer later lists an app whose id a workspace app holds, the deployment's is loaded and the workspace app is shown as `refused` with `APP_ID_SHADOWED` until its owner renames it (P7-B9).
- **A self version offered to the team** needs a new number: the publisher raises `plugin.version` in the draft and publishes with `audience: 'team'`; the new version is `pending`, and the publisher's self install stays until they install the approved one. A record is therefore always named by `{ app, version }`.

### 9.4 Approval (Q4)

| Command | Who | Refusals |
| --- | --- | --- |
| `app-version-list` `{ app? }` | Anyone: the caller's own self versions, and team versions in every state | |
| `app-version-approve` `{ app, version }` | A human owner, not the publisher, but Q4's sole owner | `OWNER_REQUIRED`, `HUMAN_REQUIRED`, `APP_APPROVER_IS_PUBLISHER`, `APP_VERSION_NOT_PENDING` |
| `app-version-decline` `{ app, version, reason }` | A human owner | `OWNER_REQUIRED`, `HUMAN_REQUIRED`, `APP_VERSION_NOT_PENDING` |
| `app-version-withdraw` `{ app, version }` | The publisher | `APP_VERSION_NOT_FOUND`, `APP_VERSION_NOT_PENDING` |
| `app-version-revoke` `{ app, version, reason }` | A human owner, or the publisher of a `self` version | `OWNER_REQUIRED`, `HUMAN_REQUIRED`, `APP_VERSION_NOT_REVOCABLE` |

**Roles by mode.** In `local` mode every person is an owner (phase 3's 7.1, `kernel/src/scope/access.ts:29`), so `OWNER_REQUIRED` never arises there and the scenarios show `APP_APPROVER_IS_PUBLISHER`; with one person in the profile, that person is the sole owner. In a `provider` deployment a member gets `OWNER_REQUIRED` for each decision, and the sole-owner exception applies only when the workspace has exactly one owner (P7-B2 covers member, owner, a second owner and the sole owner).

All decisions are human-only, never an agent's (`HUMAN_REQUIRED`), and none is an autonomy setting. The approval card shows the version's grants, commands, specialists, changelog, check result and digest, and its diff from the app's last approved version. A new pending version notifies the workspace's owners, and a decision notifies the publisher, through phase 4's notifications.

### 9.5 Installing, and loading at runtime

- **`app-install { app, version? }`** installs for the caller the latest `approved` team version, or the named one (`APP_VERSION_NOT_APPROVED` for a pending, declined or withdrawn one; `APP_VERSION_REVOKED` for a revoked one). The publisher may also install any of their own `published` self versions, the latest when none is named, which is how a self install removed is restored. **An install follows the latest approved version:** when a newer one is approved, every install of that app moves to it at its next load, and the person sees the changelog once.
- **Results:** `app-install` answers `{ install: AppInstallV1 }`; `app-uninstall` answers `{ uninstalled: { app, dataKept: true } }`.
- **`app-uninstall { app }`** removes the caller's install and keeps the app's store table, which no command deletes in phase 7 (`app-data-delete` is left to a follow-up, since deleting data needs its own confirmation design). `APP_NOT_INSTALLED` when there is none.
- **Instances.** A workspace app has one instance per person, whose id is its app id (`app-get { instance: 'readinglog' }`), as a deployment app's single instance is named.
- **The workspace package source.** At boot and on each install, uninstall, approval and revocation it reads the caller's installs, takes each version's files from the store (or the server, 9.6) instead of a `packageUrl`, checks the digest (`APP_VERSION_DIGEST`), validates the manifest as it does a deployment's (`apps/index.ts:406-413`), **refuses any kind but `worker`** (`DRAFT_KIND_INVALID`, the app shown `refused`), whatever the record says, and admits or withdraws the app without a reload.
- **Revocation.** At the moment the revoke is recorded, the revoking kernel terminates the version's worker (4.1), ending its calls in flight. Other kernels learn it from their next read of the version's state: every worker call and surface creation checks the version's state in the kernel's copy first, so no new call starts on a revoked version once the copy says so; calls already running finish, and their live ids end with them (4.1). A revoked app shows as `state: 'refused'` with a notice naming the reason and `APP_VERSION_REVOKED`, and its store is kept. How soon another browser's copy says so is Q5's bound (9.6).

### 9.6 The hosted lane (Q5)

In a hosted `provider` deployment, versions, installs and app ownership are trust records: what code runs for whom. **Routing is by audience:**

| | Local (desktop, static web) | Hosted `provider` |
| --- | --- | --- |
| Drafts, previews, `self` versions, self installs | The browser or desktop | The browser |
| Team versions, team installs, `app-owner`, decisions | The local store | The server: phase 6's `SERVER_COMMANDS` (its 6.1) gains `app-id-claim`, `app-version-offer`, `app-version-files`, `-approve`, `-decline`, `-withdraw`, `-revoke`, `app-install` and `app-uninstall` for team versions |

**Offering a team version from a browser.** The server never sees drafts. `draft-publish { audience: 'team' }` in a hosted deployment runs in the browser, which checks the draft and then calls the server's **`app-version-offer { files, changelog }`**: the packed files themselves, at most 256 KiB, inside phase 6's transport limit, `request_body_bytes` (1 MiB, its 6.2), which 256 KiB of files in their JSON envelope fits; its journal entry records the digest and file names, with the files' content redacted through the journal's `redact` (`spec/journal.md`), so the entry stays within the journal's bound. The server, authenticated as the caller, runs `checkPackedApp` again (refusing any kind but `worker`, with the same codes), computes the digest itself, checks the id's owner and uniqueness (9.3) and creates the `pending` version **in one transaction**. It is idempotent by digest: the same files offered again by the same person answer the existing version. A browser reads a team version's files from the server by digest through `app-version-files { app, version }`, allowed only to workspace members, and only for `approved` versions or, for owners and the publisher, `pending` ones.

**An agent's publication** in a hosted deployment, to either audience, is `HUMAN_REQUIRED`, by phase 6's A6 rule for agent-routed writes, since a self publish also writes `app-id-claim` on the server; locally an agent's `draft-publish` is `ask`. The builder cannot publish at all (8.1).

**Staleness (Q5).** `trust-record-snapshot` gains `appVersions` (metadata, state and digest), `appOwners` and the caller's `appInstalls`, and the browser's copy refreshes as phase 6's does: on focus, on `online` and every 60 seconds while visible. So a revocation stops new calls in another visible browser within 60 seconds, at once on focus or reconnect, and at once in the revoking browser; a browser offline keeps running the version it has until it next reaches the server. P7-B4 asserts the 60-second bound in a second browser.

### 9.7 Changing a published app

`draft-create { from: { app, version } }` copies the version's files into a new draft owned by the caller, with `plugin.version` raised by a patch, if the caller may publish the app id (9.3). Publishing it creates the next version; for a team app it is `pending` until approved, and installs follow it once approved (9.5). The scenario [change-published-app](scenarios/change-published-app.scenario.yaml) goes from the request to the new version in use.

### 9.8 Export and import (Q2)

**No promotion in the shell.** A worker app stays a worker app; making it native is `app-export`, a repository, and a deployer's listing of the built package (D54: native code is trusted code).

`app-export { app, version }` → `{ package: { name, files: string[], digest, bytes, zip } }`, `files` the zip's entry names and `zip` its bytes in base64, and a download in the chrome: a zip named `<app>-<version>.loam-app.zip` holding `loam-app.toml` (written from the manifest), `app-manifest.json`, the entry, and `CHANGELOG.md` from the versions' changelogs. Anyone who may install the version may export it. **The repository workflow accepts it** when `loam app check` passes on the unzipped directory and `loam app pack` writes an `app-manifest.json` equal to the version's (P7-B7).

**`draft-import { package: { files } }`** is the way back, D47's "a repository app can be edited in the builder": the chrome reads a `.loam-app.zip` or a directory the person picks, packs `loam-app.toml` with the manifest's reader if present, and sends the files. Only kind `worker` is accepted (`DRAFT_KIND_INVALID` for a native or view app, whose code the shell cannot hold); the draft's `from` records the package's id and version, and the id's ownership applies (9.3).

## 10. Usage (Q8)

`app-usage-get { app, since?, people?: 'me' | 'all' }` → `{ commands: { command, total, interfaces: Record<'palette' | 'agent' | 'mcp' | 'apps' | 'view' | 'automation', number>, lastAt }[], scope, people }`. The kernel counts each call of an app command as it journals it, from the context's `interface` (`spec/journal.md:37-50`), into an `app-usage` table keyed by **person, scope**, app, command, interface and day, kept 90 days. A call from a surface is marked `view`.

- By default a caller sees their own calls in the active scope. A workspace owner may pass `people: 'all'` for every person's calls in that scope in this profile or browser; anyone else gets `OWNER_REQUIRED`.
- A call is counted where it ran: in a hosted deployment that is the caller's browser, so `all` there means that browser's people. Team-wide totals wait for the collaboration service (section 20).
- The console shows it as the app's usage tab; an agent may read it at `act`.

[see-where-commands-run](scenarios/see-where-commands-run.scenario.yaml) checks the counts under two people and two project scopes.

## 11. Affordance tests

`gradeAffordances({ app, tasks, model, runs? })` in `@lushly-dev/loam-testing`: each task is `{ prompt, expect: { command, input? } }`. **What the model sees** is what the copilot sends for an installed app: the tool list built by the kernel's own tool builder from the manifest's `commands[]` (names, descriptions, input schemas) and the shell pack's skills, with the app's contexts as the copilot's context block would carry them; an app's own `skills[]` are not sent, matching 8.2. **What is graded is selection only:** the first tool call of each run, its name and its input checked against `expect`'s schema-shaped matcher; no handler runs. Each prompt runs `runs` times (default 5); the report gives per task the share of runs that chose the expected command and matched its input. With the test provider it is deterministic and runs in CI; with a configured provider it is a measure, never a gate. The exit's "an affordance test grades the app's commands" is P7-C3: the `readinglog` example's tasks graded by a scripted model in CI, and once by a real model, recorded.

## 12. The document type kit (milestone D)

A document type may declare `editor = { kit = "text" | "form" | "table" }` instead of an element or resource. The shell provides the editor: `text` over `violet-text-area`, plain text or Markdown; `form` over the console's schema form (`console/src/form.ts`); `table` over `violet-data-grid` for an array of objects. A worker app may declare only kit editors.

**Content.** D79 gives a document's content to its type; a kit-edited type cannot hold it, so the shell holds it for the type, which amends D79 for kit editors only. The content is a row of the document's own table, in the same store as the document and with its access: readable and writable by whoever may open the document, through `document-content-get { document }` and `document-content-set { document, content, revision }`, validated against `content_schema` (`DOCUMENT_CONTENT_INVALID`), at most 256 KiB (`DOCUMENT_CONTENT_TOO_LARGE`), with an optimistic `revision`: `document-content-set` answers `{ revision }`, a new document's content (its template's, or empty) is revision 0, and a stale `revision` is `DOCUMENT_CONTENT_CONFLICT`. A kit type declares `editor = { kit }` in place of `editor.element` or `editor.resource` (the v5 schema admits it); its `binding`, `instance_commands` and `templates` are as any type's. The type's instance commands read it through the `documents` grant. **It is local** where documents are local: in a hosted deployment, in each browser, as phase 6 leaves documents. Editing one document together across browsers is the collaboration service's (section 20), and its seam is reserved: a kit editor's content is the only shell-held app content, so the service syncs that table and nothing in a worker.

## 13. Events, actions and automations (milestone D)

### 13.1 Declared events and actions

An app declares `events[]` (`{ name, description, payload_schema }`) and emits them with `ctx.events.emit(name, payload)` from a handler, under its live call (4.1). The kernel validates the payload against the schema and appends it to the workspace's **event log**, the durable table phase 5's events use (P5 897-915), with a sequence number, the emitting app, the actor and the scope; retention is that log's. Events carry payloads, unlike today's `app-mutated` projections (P5 919). A command marked `action = true` may be an automation's action. Events are produced only by handlers, so only where a kernel runs; nothing produces events while every kernel is closed.

### 13.2 Automations

```ts
/** An automation (13.2). Table `automation`; owned by its creator, in one scope. */
export interface AutomationV1 {
	id: `aut_${string}`; title: string; creator: string; scope: string;
	trigger: { app: string; event: string };
	action: { app: string; command: string; input: Record<string, unknown> };  // templated scalars only
	cursor: number;                          // the last event sequence it has handled
	lastRun?: { seq: number; at: string; outcome: 'ok' | 'error' | 'pending' | 'interrupted' | 'missed' };
	state: 'active' | 'paused'; createdAt: string;
}
```

`automation-create { title, trigger, action }`, `automation-list`, `automation-pause`, `automation-delete`; human-only (`HUMAN_REQUIRED`). The action's input may set a scalar field to `${{ event.<field> }}`, a scalar of the payload; the substituted input is validated against the action's schema before it runs (`AUTOMATION_ACTION_INVALID`). **No schedules** in phase 7: a time trigger needs a format, a time zone and a missed-run rule, and is left to a later amendment.

### 13.3 Running one (D171's `event-ack`)

- **One executor.** In each browser or desktop, the kernel takes a Web Lock named for the workspace's automations; only the holder runs them, so two tabs never both do.
- **Identity and once.** A run is identified by `(automationId, eventSeq)`. The executor records the run, then calls the action, then acks: `event-ack { automation, seq }` moves the cursor after the run's outcome is recorded. A run found recorded but not acked after a crash is not called again; it is marked `interrupted` for the creator to see.
- **As the creator.** The action runs through the agent interface with `interface: 'automation'`, as the creator, in the automation's scope, under the creator's autonomy settings. The creator's current access is checked at each run; lost access pauses the automation. An `ask` becomes a confirmation for the creator (`CONFIRMATION_PENDING`); the run waits for it and the cursor waits with it.
- **Missed.** An event older than the log's retention when the executor reaches it is recorded as `missed`, never run late.
- **Loops.** An action's own emitted events never trigger an automation (depth 1); the run's journal entry names the event it answered.

Where a kernel runs: the desktop or an open browser. A hosted server runs none in phase 7.

## 14. Tests

### 14.1 Exit rows

| Row | Milestone | Asserts |
| --- | --- | --- |
| P7-A1 | A | `build-draft-from-description`, `try-draft-on-console`, `check-refuses-broken-draft`, `discard-draft` pass on Loam's runner; `DRAFT_TOO_LARGE` and `DRAFT_PATH_INVALID` by unit |
| P7-A2 | A | A draft's preview renders its surface through the renderer in Chromium, Firefox and WebKit, and on the desktop in WebView2, WebKitGTK and WKWebView |
| P7-A3 | A | Step 0a's M3 as a conformance case in each engine, P5-A2's style: a worker app's code cannot reach `fetch`, XHR, `WebSocket`, `EventSource`, `importScripts` of another origin or `data:`, `eval`, `RTCPeerConnection` (in a nested `blob:` worker too), `navigator.serviceWorker.register`, or any of the shell's storage; no listener receives an HTTP request, a STUN packet or an ICE check; and the entry's code never runs in the frame's document. In WKWebView through `desktop/test/macos/barrier.test.ts`'s harness |
| P7-A4 | A | A worker app's frame cannot call Tauri's IPC and reaches no command (phase 5's D153 count) |
| P7-A5 | A | The renderer refuses each record of a corpus of hostile batches (URLs, `on*`, `style`, `srcdoc`, unknown tags and names, out-of-type values such as `violet-text-field` `type="file"`, deep and wide trees) and never sets `innerHTML`; each allowed name's control is checked inside its component; after a 1,000-render burst and after a refused batch the tree equals the worker's last request |
| P7-A6 | A | The builder, with the test provider's script, creates, writes, checks and previews its bound draft, every call journaled with the agent and the person; a tool outside its subset and a call naming another draft are refused on the host |
| P7-A7 | A | `checkPackedApp` in the browser and `loam app check` in Node give equal reports for one fixture set of valid and invalid packages |
| P7-A8 | A | Section 15's budgets |
| P7-A9 | A | 4.1's bindings: late, timed-out and post-person-change context writes refused and writing nothing; one call's scope unusable by another; a read-only surface cannot mutate |
| P7-A10 | A | A preview's commands are on its instance only: `draft-command-run` reaches the draft and never a same-named published command; its `calls`, `documents` and `events` are refused |
| P7-B1 | B | `publish-to-self`, `publish-to-team`, `install-team-app`, `decline-team-version`, `revoke-team-version`, `change-published-app`, `export-app-package`, `import-app-package` pass on Loam's runner (local criterion) |
| P7-B2 | B | The same on a hosted `provider` deployment in two browsers, with a member (`OWNER_REQUIRED` for each decision), two owners, and a sole-owner workspace (`selfApproved`); a browser's attempt to write a team record directly is refused; `app-version-offer` re-checks, computes the digest and is idempotent |
| P7-B3 | B | An agent's `app-version-approve`, `-decline`, `-revoke`, `automation-create` is `HUMAN_REQUIRED` over every interface; an agent's hosted publish, either audience, is `HUMAN_REQUIRED` |
| P7-B4 | B | A revocation stops new calls in a second visible browser within 60 seconds and at once on its focus; a running call finishes; an offline browser stops at reconnect |
| P7-B5 | B | A version's files are byte-identical when read back, and a changed byte fails its digest (`APP_VERSION_DIGEST`) |
| P7-B6 | B | Boot admits installed versions with no request to a `packageUrl`; a stored version whose manifest says `native` or `view` is refused, its code never loaded |
| P7-B7 | B | An exported package passes `loam app check`, `loam app pack` writes the version's `app-manifest.json`, and the package runs unchanged when a deployer lists it |
| P7-B8 | B | A preview is never in `app-list`, never callable by another app, and never served over MCP |
| P7-B9 | B | Two people publishing one new id at once, self or team, locally and through `app-id-claim`: one owner, one `APP_ID_TAKEN`; a team version of an id another person owns is `APP_OWNER_REQUIRED`; a later deployment app with that id shadows the workspace app (`APP_ID_SHADOWED`) |
| P7-B10 | B | Competing approve, decline, withdraw and revoke on one version: exactly one wins, the other gets its state's refusal |
| P7-C1 | C | `see-where-commands-run` passes |
| P7-C2 | C | The usage view renders in the console and passes axe WCAG 2.2 AA in light, dark and high contrast |
| P7-C3 | C | `gradeAffordances` grades the `readinglog` example in CI with a scripted model; one recorded run with a real model |
| P7-D1 | D | `kit-document-editor` passes; each kit editor passes axe; a stale `revision` is `DOCUMENT_CONTENT_CONFLICT` |
| P7-D2 | D | `automate-on-event` passes |
| P7-D3 | D | An event emitted before the shell closed runs its automation once at the next start; two tabs run it once; a crash between run and ack does not run it twice |
| P7-D4 | D | An automation's `ask` becomes the creator's confirmation, never a silent run; lost access pauses it |
| P7-D5 | D | An event past retention is `missed`; an action's own event triggers nothing |

### 14.2 The runner

`[person: <id>]` joins the directive grammar (`kernel/scenarios/directives.ts`), before `[caller:]`: the step runs as that person in the same profile, as phase 3's local mode switches people. The `p7-base` seed and its overlays live in `scenarios/seeds/`; a scenario names one `seed:<name>` tag, and an overlay's seed file names its base. `kernel/src/scenarios.test.ts` gains this folder once milestone A's runner work lands; until then the files are checked by `afd scenario validate`, not run.

## 15. Budgets

Gzip ceilings in `web`'s budget, from step 0a's M4 measurements plus a margin; nothing is added to first paint, and the shell loads none of these until a worker app, a draft or the builder section is opened.

| Chunk | Measured (spike) | Ceiling |
| --- | --- | --- |
| `runtime.js`, in the worker | 860 B (the API alone) | 4 KB, with the handler and surface ports and the diff |
| The frame: bootstrap, renderer, allow-list and version 1's kit | 36,116 B | 44 KB |
| The builder section | not measured | set by step 5 |
| `checkPackedApp`'s chunk, with Acorn | not measured | set by step 1 |

A step that exceeds a ceiling raises it in its pull request with the measurement and the reason (D115, D161).

## 16. Accessibility

The renderer keeps the kit's roles and names; a tree may set 4.4's ARIA names only, and `aria-labelledby`, `aria-describedby` and `for` only to its own keys. Focus moves into a worker surface's frame and out with the shell's part order; the frame forwards the shell's shortcuts. The builder section, the approval card and the usage view pass axe WCAG 2.2 AA in light, dark and high contrast in the Chromium suite.

## 17. Failure modes and error codes

| Code | When | Suggestion names |
| --- | --- | --- |
| `DRAFT_NOT_FOUND` | No draft of the caller's with that id | `draft-list` |
| `DRAFT_NOT_BOUND` | A bound builder session naming another draft (8.1) | the bound draft |
| `DRAFT_FILE_NOT_FOUND` | No such file in the draft | `draft-get` |
| `DRAFT_PATH_INVALID` | A path outside 5.2's rule | the rule |
| `DRAFT_TOO_LARGE` | A file or the draft over 3.2's limits | the limit |
| `DRAFT_CHECK_FAILED` | Publishing, previewing or running when the last check failed | `draft-check` |
| `DRAFT_CHECK_STALE` | Publishing after a file changed since the check | `draft-check` |
| `DRAFT_KIND_INVALID`, `DRAFT_APP_MISMATCH`, `DRAFT_ENTRY_PARSE`, `DRAFT_ENTRY_INCOMPLETE`, `DRAFT_HANDLER_MISSING`, `WORKER_GRANT_REFUSED`, `WORKER_SURFACE_INVALID` | Check findings (section 6) | the fix |
| `PREVIEW_GRANT_REFUSED` | A preview's `calls`, `documents`, `projects` or `events` (7.1) | publishing to self |
| `APP_ID_INVALID` | No valid id from the title, or a reserved one | an explicit `app` |
| `APP_ID_TAKEN` | An id already in the workspace's one namespace (any person's version of either audience, or a deployment app) | another id |
| `APP_ID_SHADOWED` | A deployment app now holds a workspace app's id | a new draft with another id |
| `APP_OWNER_REQUIRED` | Publishing, `from` or importing an id the caller does not own | the app's owner |
| `APP_VERSION_EXISTS` | The manifest's version is already published | raising `plugin.version` |
| `APP_VERSION_NOT_FOUND` | No such version visible to the caller | `app-version-list` |
| `APP_VERSION_NOT_PENDING` | Deciding or withdrawing a version not pending | `app-version-list` |
| `APP_VERSION_NOT_REVOCABLE` | Revoking a version not approved or published | `app-version-withdraw` or `-decline` |
| `APP_VERSION_NOT_APPROVED` | Installing a pending, declined or withdrawn team version | `app-version-list` |
| `APP_VERSION_REVOKED` | Installing or calling a revoked version | `app-version-list` |
| `APP_VERSION_DIGEST` | A version's files do not match its digest | reinstalling |
| `APP_APPROVER_IS_PUBLISHER` | Approving one's own version where another owner exists | another owner |
| `APP_NOT_INSTALLED` | Uninstalling what the caller has not installed | `app-list` |
| `APP_HANDLER_FAILED` | A worker handler threw or returned no `CommandResult` (3.3) | the handler |
| `APP_CALL_ENDED` | A worker's context operation for a dead call id (4.1) | |
| `WORKER_RENDER_REFUSED` | A tree over 4.5's limits or malformed | the limit |
| `WORKER_TIMEOUT` | A handler call over 30 s | |
| `AUTOMATION_ACTION_INVALID`, `AUTOMATION_NOT_FOUND`, `DOCUMENT_CONTENT_INVALID`, `DOCUMENT_CONTENT_TOO_LARGE`, `DOCUMENT_CONTENT_CONFLICT` | Milestone D | |
| `OWNER_REQUIRED`, `HUMAN_REQUIRED`, `CONFIRMATION_PENDING`, `COMMAND_NOT_FOUND` | Existing codes, as their phases define | |

## 18. Security

| # | Threat | From | Barrier | Test |
| --- | --- | --- | --- | --- |
| T1 | A workspace app sends its data out | Its code | The code runs only in a `blob:` worker under `connect-src 'none'`, which has no `RTCPeerConnection` (4.2, D189) | P7-A3 |
| T2 | It reaches the shell's or another app's data | Its code | An opaque-origin frame; ports bound to live calls and surfaces, checked on the kernel's end; `calls` grants (4.1) | P7-A3, P7-A9 |
| T3 | It injects markup, script or a file input through its tree | Its code | 4.4's typed allow-list; no HTML, URLs or handlers (4.3) | P7-A5 |
| T4 | It reaches desktop IPC | Its frame | WebView2 delivers IPC only from the top document; Tauri's key; the frame holds no IPC script (phase 5's D153) | P7-A4 |
| T5 | A person's code reaches colleagues unreviewed | A member | Team versions wait for an owner; the server holds the records and re-checks in provider mode (9.4, 9.6) | P7-B1, P7-B2 |
| T6 | An agent approves, revokes, publishes to the team or automates | A prompt or injected content | Human-only commands; the builder's host-enforced tool subset (8.1, 9.4, 13.2) | P7-A6, P7-B3 |
| T7 | A version's files change after approval | The store | Digest checked at every load (9.2, 9.5) | P7-B5 |
| T8 | A draft is promoted to trusted code | Anyone, or a tampered store | No promotion in the shell (9.8); the package source admits only kind `worker` (9.5) | P7-B6 |
| T9 | It exhausts the shell | Its code | 4.5's limits; the worker is restarted on timeout | P7-A5 |
| T10 | Someone takes over another's app id, or hides behind a deployment's | A person | App-id ownership and atomic uniqueness at publish (9.3) | P7-B9 |
| T11 | A preview changes live work | A draft | Instance-bound commands and narrowed grants (7.1) | P7-A10 |

The frame's own document has WebRTC (section 0's M2) but runs only the shell's built files, the same trust as the shell's own page; T3's renderer rules are what keep it so. When the collaboration service syncs kit content (12), a worker app's data could leave through it; that service's specification answers that, before it syncs any.

**Account deletion (D184).** Drafts, previews, self versions, installs, automations, usage rows and journal entries are personal and deleted with the person. Team versions and `app-owner` rows stay, since others may run them, with the publisher shown as a removed person's opaque id; a workspace owner becomes the owner of the ids the person owned.

## 19. Steps

| Step | Holds | Milestone |
| --- | --- | --- |
| 0a | The spike (section 0) | Done, 2026-12-05 |
| 1 | Manifest v5 and the `worker` kind's check rules, `checkPackedApp` and the check port (3, 6) | A |
| 2 | The frame, its policy on every host, and the runtime with its ports and bindings (4.1, 4.2) | A |
| 3 | The renderer and the allow-list, with P7-A5's corpus (4.3, 4.4) | A |
| 4 | Drafts and their commands; `[person:]` and the seeds (5, 14.2) | A |
| 5 | Preview, `draft-command-run`, the builder section and the console as first stage (7) | A |
| 6 | The builder agent, session binding and its skills (8) | A |
| 7 | Milestone A's exit rows | A |
| 8 | Versions, app ownership, publishing, approval, withdraw, revoke and the workspace package source (9.1 to 9.5, 9.7) | B |
| 9 | The hosted lane: `app-version-offer`, the server's records and the snapshot (9.6) | B |
| 10 | Export and import (9.8) | B |
| 11 | Milestone B's exit rows | B |
| 12 | Usage (10) | C |
| 13 | Affordance tests (11) | C |
| 14 | The exit | C |
| 15 | The document type kit (12) | D |
| 16 | Events, actions and automations (13) | D |

## 20. Out of scope, and the seams reserved

- A server-side runtime for workspace apps, and serving their commands over the hosted MCP.
- Sharing a draft between people, or two people editing one draft.
- Editing a kit document together across browsers, and team-wide usage totals: the collaboration service's.
- A push channel for trust records: revocation reaches other browsers within Q5's bound.
- A worker app with its own CSS, canvas, raw DOM, file input or drag and drop beyond what the allow-list's components give; more than one surface.
- Deleting an app's data (`app-data-delete`).
- Promotion to native in the shell (Q2).
- An app store or catalog beyond the workspace's versions (D49: "no app store").
- Scheduled automations, and automations on the hosted server.

## Review

Two independent reviews of `c1951982`, with their findings recorded in the pull request's findings block: GPT-6.2 Astra at `high` (24 blockers, 6 improvements) and Claude Opus 5.5 (10 blockers, 26 improvements), many the same. Each is answered here:

| Finding | Answered in |
| --- | --- |
| WKWebView not measured | Section 0's WKWebView column, measured in the real app; P7-A2 and P7-A3 run there |
| Ports checked by keys, not bound to calls and surfaces | 4.1's bindings, P7-A9 |
| Allow-list values unbounded (`type="file"`) | 4.4's typed table, P7-A5 |
| Hosted team publish has no file transfer | 9.6's `app-version-offer` |
| Revocation "at once" in another browser | 9.5 and 9.6, Q5, P7-B4 |
| Local mode has no members | 9.4's roles by mode, Q4, P7-B2 |
| App id ownership and races | 9.3, P7-B9 |
| Decision history and transitions | 9.1, 9.2, P7-B10 |
| Routing by audience; restoring a self install; agent team publish | 9.5, 9.6 |
| Invalid ids and incomplete manifest | 3.2 |
| Check's TOML path, trust shape, grant codes, package cycle | Section 6 |
| Module entry the spike did not run | 3.3, Q3 |
| Handlers return `CommandResult`; `ctx.now`; `ctx.client.call` | 3.3 |
| Coalescing can drop operations | 4.3's order and backpressure |
| Preview's commands unbound; grants wide | 7.1, P7-A10 |
| Replay of drafts | 5.2's journaling |
| No repository → draft path | 9.8's `draft-import` |
| Collaborative kit editing | 12, Q1 |
| Automations' exactly-once | 13.3, P7-D3 |
| Whose usage | 10, Q8 |
| Builder identity, tool subset, session binding | 8.1, P7-A6 |
| Scenarios' outcomes, inputs, ids, seeds | The scenario files; Jobs |
| Coverage statement; wire and allow-list normative; affordance sources; schedules; D184; questions | Jobs; 4.3; 11; 13.2; 18; Questions |

## Decisions recorded

On approval (2026-12-05) the decision log gained D190 to D196:

- **Drafts and published apps:** `draft-*` for drafts and `app-*` for published apps (5.2); the `worker` kind, which the workspace store alone admits (3.1); a worker app's entry is one classic script against the runtime's `loam` global (Q3).
- **Trust:** worker ports bound on the kernel's end to live calls and surfaces (4.1); the typed allow-list's first version (Q6); app-id ownership by first publisher (9.3); the approval rule (Q4); revocation within the snapshot's bound (Q5); no promotion in the shell (Q2).
- **Scope:** the exit's milestones, with the kit and automations after it (Q1), amending **D49**'s and **D171**'s placement; usage per person and scope (Q8).

They amend: **phase 5's 9.5 and 9.6** (a shell agent, `shell/builder`, beside packs' specialists, 8.1); **architecture section 8** ("drafts run sandboxed until a person promotes them" becomes "worker apps stay sandboxed; native means export", and its command names become 5.2's); **architecture section 9**'s phase 7 row's command names; **D47** (promotion is export and a deployer's listing; a repository app returns through `draft-import`, worker kind only); **D79** (a kit editor's content is held by the shell for its type, 12).
