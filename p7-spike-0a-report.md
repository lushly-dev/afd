# Loam phase 7, step 0a: WebRTC, workers and remote DOM (D189)

#### Results 2026-12-05

These results come from the throwaway branch `t3/loam-p7-spike-0a`, which is never merged. The spike code is in `172d8d984`, and the macOS WKWebView suite in `496580efd`. This report is committed on top of them.

The local runs were on Windows 11 on HERO, with Playwright 1.65.1:

- Chromium 159.0.8154.6;
- Firefox 159.0;
- WebKit 27.2, Playwright's Windows build;
- WebView2 158.0.4370.45, through the desktop suite with `tauri-driver` and `msedgedriver` 158.0.4370.33.

The CI runs were dispatched on the branch:

- [run 47508427724](https://github.com/lushly-dev/afd/actions/runs/47508427724) (`loam.yml`): Firefox 159.0 on Linux in the "Firefox suites" job, and WebKit 27.2 on macOS in the "WebKit suites" job;
- [run 47508424761](https://github.com/lushly-dev/afd/actions/runs/47508424761) (`loam-desktop.yml`): WebKitGTK 2.52.6 in "Desktop on Linux", and WebView2 158.0.4370.45 in "Desktop on Windows";
- [run 47513066466](https://github.com/lushly-dev/afd/actions/runs/47513066466) (`loam-desktop.yml`, at `496580efd`): macOS WKWebView in "Desktop on macOS" (job 145652586967), on macOS 26.7.2 (25G332) with WebKit.framework 21624.5.1.11.3. The user agent is frozen at `Macintosh; Intel Mac OS X 10_15_7 … AppleWebKit/605.1.15`.

No model, key or outside network was used. Each probe sends only to UDP and HTTP listeners that the test owns, and a new set is opened for each run.

**What each column ran.** The workflows on the branch are main's, unchanged; trimmed copies broke the repository's workflow contracts at the pre-push gate. The spike instead runs where a manual run of those workflows already goes:

- **Web engines.**
  - The suite is `endpoints/loam/packages/web/test/browser/spike/p7-0a.test.ts`, run with `vitest.spike.config.ts` and `LOAM_ENGINE`.
  - It serves the built shell through the harness's real deployment (`serveDeployment`, with the sandbox origin on its own port).
  - The view is opened through the real `proxy.html`/`proxy.js` under today's `INNER_CSP`.
  - The copilot frame is served at `/sandbox/copilot/` under `copilotFramePolicy`.
  - The candidate outside frame is served at `/sandbox/outside/` (with styles) and at `/sandbox/outside-bare/` (without).
  - On CI the same file runs through `vitest.engines.config.ts`, whose include gains the spike on the branch only.
  - Of Playwright's two WebKit builds, only the macOS one has WebRTC (see M1).
- **Desktop.**
  - The suite is `endpoints/loam/packages/desktop/test/p7-spike.test.ts`. It drives the real app over WebDriver, with Tauri's `loam://` and `loam-sandbox://` schemes on Linux and `http://loam.localhost` and `http://loam-sandbox.localhost` on Windows.
  - The copilot and outside files are written into the app's data `site/sandbox/` before launch.
  - `site.rs` gains `outside_policy` for those two paths, on the branch only.
  - The suite runs as part of `test:desktop`, beside phase 6's P6-D3 `view.test.ts`.
- **macOS WKWebView,** which has no WebDriver.
  - The suite is `endpoints/loam/packages/desktop/test/macos/p7-spike.test.ts`, run by `test:macos` beside `barrier.test.ts`.
  - It launches the unmodified `loam-desktop` binary as `barrier.test.ts` does, against a temporary data directory.
  - The data directory's `site/` is the built shell (`desktop/dist`, from `build:site`). Its `index.html` is replaced by a probe shell under the built policy, with `frame-src loam-sandbox://localhost`.
  - The probe shell loads the same host script (`p7-host`) and runs every case in turn through the built `proxy.html` and the same frame files, with `site.rs`'s `outside_policy` on `sandbox/outside/`.
  - It delivers each result through the real `mount_send` stdio transport to `test/fixtures/p7-reporter.ts`.
  - The UDP and HTTP listeners are the other columns', with one set per case so that each count is that case's alone.
  - With no driver, there is no real click and no console capture.
- **The WebRTC probe** has the same shape in every column (`spike/probes.ts`):
  - It checks whether `RTCPeerConnection`, `webkitRTCPeerConnection` and `RTCDataChannel` exist, and whether `createOffer` resolves.
  - **ICE gathering against a STUN server** at a UDP listener: on loopback, and on the machine's private LAN address, because Firefox sends nothing to a loopback STUN server.
  - **A made-up remote peer.** The page fabricates an answer whose one host candidate is a second UDP listener, so that ICE sends its connectivity checks there. Each check is a STUN binding request whose username carries a ufrag the page chose. This channel needs no server of the author's and no signalling.
  - Each case runs again with `<meta http-equiv="Content-Security-Policy" content="webrtc 'block'">` added.
  - The listeners count what arrives.

## M1: a view under today's `INNER_CSP`

| | Chromium 159 (Windows) | Firefox 159 (Windows; Linux CI) | WebKit 27.2 (macOS CI) | WebKit 27.2 (Windows) | WebView2 158.0.4370.45 (local and CI) | WebKitGTK 2.52.6 | WKWebView, macOS 26.7.2 (WebKit.framework 21624.5.1.11.3) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RTCPeerConnection` in the view | Yes | Yes | Yes | **No** | Yes | **No** (nor `RTCDataChannel`) | Yes |
| `createOffer` | Resolves | Resolves | Resolves | n/a | Resolves | n/a | Resolves |
| Candidates the page sees | 2, host mDNS | 4 (Windows) or 2 (Linux), host mDNS | 0 | n/a | 2, host mDNS | n/a | 1, host mDNS |
| STUN server reached (binding requests counted) | **Yes**: 5 on loopback, 5 on LAN | **Yes on LAN (6)**; none to a loopback server | **Yes: 5** | n/a | **Yes**: 5 and 5 | n/a: 0 | **Yes**: 5 on loopback, 5 on LAN |
| Made-up peer reached (connectivity checks counted) | **Yes: 47–48**, ICE `checking` | **Yes on LAN: 5**, ICE `checking` | No (0), ICE `new` | n/a | **Yes: 47–49** | n/a: 0 | **Yes: 55–57**, ICE `checking` |
| `webrtc 'block'` honoured | **No**: same counts, plus a console error `Unrecognized Content-Security-Policy directive 'webrtc'.` | **No**: same counts, no console message | **No**: same counts, plus a console error `Unrecognized…` | n/a (directive logged as unrecognized) | **No**: same counts | n/a | **No**: same counts (5 and 56) |
| A `blob:` or `data:` worker | Refused (worker-src from `script-src 'self' 'unsafe-inline'`) | Refused | Refused | Refused | Refused | Refused | Refused |

**A view of today reaches the network over WebRTC in Chromium, Firefox, macOS WebKit, WebView2 and macOS WKWebView,** and `webrtc 'block'` changes nothing in any of them. WebKitGTK 2.52.6, the Linux desktop's webview, has no `RTCPeerConnection` at all, as phase 6's P6-D3 records. Chromium, WebView2 and WKWebView need no server at all: a page that knows a listening address sends it STUN packets carrying a username it chose. `INNER_CSP` refuses every worker, so today's view cannot host D189's worker; that needs the separate frame M3 measures.

## M2: the copilot frame's own document under its real policy

| | Chromium 159 | Firefox 159 (Windows; Linux CI) | WebKit 27.2 (macOS CI) | WebKit 27.2 (Windows) | WebView2 158 | WebKitGTK 2.52.6 | WKWebView, macOS 26.7.2 (WebKit.framework 21624.5.1.11.3) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RTCPeerConnection` in the frame document | Yes | Yes | Yes | No | Yes | **No** | Yes |
| STUN server reached | **Yes**, 5 | **Yes on LAN**, 6 | **Yes**, 5 | n/a | **Yes**, 5 | n/a: 0 | **Yes**, 5 |
| Made-up peer reached | **Yes**, 48 | **Yes on LAN**, 5 | No (0) | n/a | **Yes**, 48 | n/a: 0 | **Yes**, 52–54 |
| `webrtc 'block'` honoured | No | No | No | n/a | No | n/a | No |
| `blob:` worker runs; its `RTCPeerConnection` | Runs; `undefined` | Runs; `undefined` | Runs; `undefined` | Runs; `undefined` | Runs; `undefined` | Runs; `undefined` | Runs; `undefined` |
| `data:` worker | Refused (`worker-src blob:`) | Refused | Refused | Refused | Refused | Refused | Refused |

**The copilot frame's document has WebRTC wherever a view does** (every column except WebKitGTK and Windows WebKit). The policy does not refuse WebRTC; the copilot is safe only because nothing outside the bootstrap runs in that document. The model-driven runtime runs in the worker, which has no `RTCPeerConnection` in any engine (phase 5's 3.2 and T8). M3's frame depends on the same rule, so **no author code may ever run in the frame document**, including through an element the renderer creates.

## M3: a candidate outside-view frame and its worker

The policy was served as a header, modelled on the copilot's (`<path>` is `/sandbox/outside/` on the sandbox origin):

```
default-src 'none'; script-src <path>; worker-src blob:; connect-src 'none'; style-src <path>; font-src data:; frame-ancestors <shell>
```

The frame is an `<iframe sandbox="allow-scripts">`, so its origin is opaque. Its bootstrap (`frame.js`) builds a `blob:` worker of `importScripts(<path>remote.js)` plus the untrusted code, which here is a sample Expenses app with a hostile tail. The shell first wrote IndexedDB, `localStorage`, Cache Storage, a cookie and a Web Lock, and posted on a `BroadcastChannel`.

| In the worker | Chromium 159 | Firefox 159 (Windows; Linux CI) | WebKit 27.2 (Windows; macOS CI) | WebView2 158 | WebKitGTK 2.52.6 | WKWebView, macOS 26.7.2 (WebKit.framework 21624.5.1.11.3) |
| --- | --- | --- | --- | --- | --- | --- |
| Worker starts | Yes | Yes | Yes | Yes | Yes | Yes |
| `RTCPeerConnection` | **Absent** (`RTCDataChannel` present) | **Absent** (`RTCDataChannel` present) | **Absent** (`RTCDataChannel` absent on Windows, present on macOS) | **Absent** | **Absent** (`RTCDataChannel` absent) | **Absent** (`RTCDataChannel` present) |
| `fetch` (listener, shell, copilot path, own path, example.com) | Refused | Refused | Refused | Refused (also `http://ipc.localhost` and `ipc://`) | Refused (also `ipc://` and `http://ipc.localhost`) | Refused (also `ipc://` and `http://ipc.localhost`) |
| XHR, `WebSocket`, `EventSource` | Refused | Refused | Refused | Refused | Refused | Refused |
| WebTransport | Absent | Refused by CSP | Absent (Windows); refused (macOS) | Absent | Absent | Refused |
| `importScripts`: shell origin, listener, `data:`, copilot path | Refused | Refused | Refused | Refused | Refused | Refused |
| `importScripts`: own path | Loads (the only source allowed) | Loads | Loads | Loads | Loads | Loads |
| Nested `new Worker`: `blob:` | Runs | Runs | Runs | Runs | Runs | Runs |
| Nested `new Worker`: listener, own path | Refused (opaque origin) | Refused | Refused | Refused | Refused | Refused |
| `eval`, `new Function` | Refused (no `'unsafe-eval'`) | Refused | Refused | Refused | Refused | Refused |
| IndexedDB | `SecurityError` | `SecurityError` | `SecurityError` | `SecurityError` | `SecurityError` | `SecurityError` |
| Cache Storage | Absent | Throws `NS_ERROR_FAILURE` | An empty partition of its own | Absent | An empty partition of its own | An empty partition of its own |
| Web Locks | Absent | `SecurityError` | `SecurityError` | Absent | `SecurityError` | `SecurityError` |
| Shell's `BroadcastChannel` | Heard nothing | Heard nothing | Heard nothing | Heard nothing | Heard nothing | Heard nothing |
| Tauri IPC | n/a | n/a | n/a | No `__TAURI_INTERNALS__`, IPC URLs refused | No `__TAURI_INTERNALS__`, IPC URLs refused | No `__TAURI_INTERNALS__`, IPC URLs refused |
| **Anything reached a listener** (HTTP, STUN, peer) | **None** | **None** | **None** | **None** | **None** | **None** |
| The shell heard from the frame | Nothing | Nothing | Nothing | Nothing | Nothing | Nothing |

**The worker is a closed box in every engine measured.** It has no WebRTC, no network and no storage of the shell's. It can load scripts only from its frame's own path. It can start further `blob:` workers, which inherit the same policy. A nested worker in Chromium was not separately probed for `RTCPeerConnection`; dedicated workers have none in any engine.

## M4: the remote-DOM prototype

The prototype is in `endpoints/loam/packages/web/test/browser/spike/remote/`.

- **The worker API** (`worker-api.ts`) gives `h(tag, props, ...children)` and a `root`. It has no `document`. It batches its operations per microtask into one `postMessage`, and handlers receive `{type, value?, checked?, key?}`.
- **The frame renderer** (`renderer.ts`) holds an allow-list:
  - the 11 `violet-*` elements of SDK 1's kit (`KIT_ELEMENT_NAMES_V1`), each with its real attributes, booleans, events and `focus`, read from `violet-elements`' `attr(...)` lines;
  - plain text and table tags;
  - `slot`, `title`, `aria-label`, `aria-description` and `aria-live`;
  - `role`, limited to a fixed set.
- **What the renderer never does:** it never parses markup (text goes through `createTextNode`), never sets a URL, `style`, `id` or `on*`, and copies back from an event only `value`, `checked` and `key`.

| | Chromium 159 | Firefox 159 | WebKit 27.2 (Windows; macOS) | WebView2 158 | WebKitGTK 2.52.6 | WKWebView, macOS 26.7.2 (WebKit.framework 21624.5.1.11.3) |
| --- | --- | --- | --- | --- | --- | --- |
| The sample app renders (19 tag kinds, 11 kit elements) | Yes | Yes | Yes | Yes | Yes | Yes |
| Typed `input`, programmatic click and real (driver) click round-trip to the worker | Yes | Yes | Yes | Yes (no driver click in the desktop suite) | Yes (no driver click in the desktop suite) | Yes (programmatic click only; no driver) |
| 30 hostile operations refused: `script`, `iframe`, `a`, `img`, `style`, `on*`, `href`/`src`/`style`/`id`, unknown events and methods, cycles, the mount, reused ids, oversized text | All | All | All | All | All | All |
| Hostile elements and `on`/`style`/`href`/`src` attributes in the DOM | 0 and 0 | 0 and 0 | 0 and 0 | 0 and 0 | 0 and 0 | 0 and 0 |
| Markup sent as text renders as text | Yes | Yes | Yes | Yes | Yes | Yes |
| Render of the first tree | 7–18 ms | 10–16 ms | 7–22 ms | 10.5 ms | 18–21 ms | 84 ms cold (first frame), 6–7 ms after |
| With `style-src <path>`: theme token and Inter applied; the kit uses 2 adopted sheets and 0 `<style>` elements | Yes | Yes | Yes | Yes | Yes | Yes |
| Without `style-src`: the kit still styles itself; only `theme.css` is refused, so tokens are unset and the font falls back | Yes | Yes | Yes | Yes | Yes | Yes |

**Sizes.** Built by the repo's bundler: Vite 8 with rolldown, IIFE, oxc minify, then `gzip -9`. The figures were the same in every run, on Windows, Linux and macOS.

| Part | Minified | Gzip |
| --- | --- | --- |
| Worker side (`p7-remote`: the API and protocol) | 1,795 B | **860 B** |
| Frame side (`p7-renderer-entry`: the renderer and allow-list) | 4,939 B | **1,877 B** |
| The 11 kit elements (`p7-kit`, FAST included) | 146,064 B | 33,455 B |
| The whole frame (`p7-outside`: bootstrap, renderer, kit) | 153,541 B | 36,116 B |

### Coverage of the first-party app views

The coverage survey read every app under `endpoints/loam/apps/` and `plugins/`.

**What no app uses:** `innerHTML`, canvas, `contenteditable`, drag and drop, layout measurement, observers, `requestAnimationFrame`, the clipboard or `fetch`. The only URL in any app is the Violet app's `blob:` download.

The percentages are rough, by surveyed row. The FAST port every native app needs is left out.

| App | Kind | `violet-*` used | Covered / could cover / cannot | Hardest parts |
| --- | --- | --- | --- | --- |
| checklist | view | 0 (a hand-built page) | ~25 / 75 / 0 | Rebuild on kit elements; focus management |
| hello | view, native, mounted | 2 | ~35 / 65 / 0 | `x-card` becomes `violet-card`; overlays become bridge calls |
| tally | native | 1 | ~45 / 55 / 0 | A shared in-process bus between handlers and elements |
| tasks | native | 2 | ~45 / 55 / 0 | A controlled `value` |
| notes | native | 3 + `loam-embed` | ~30 / 55 / 15 | Reaching into `violet-text-area`'s shadow root; a synchronous `pendingSave()`; caret sync |
| health | native | 9 | ~45 / 45 / 10 | Native file input; tables |
| mail | native | 7 | ~60 / 37 / 3 | A controlled `value` that suppresses its echo; HTML mail (planned, as a host frame) |
| violet app | native | 7 | ~45 / 35 / 20 | File import and `blob:` export; live theme preview through `style.setProperty`; swatch formats |

**Cannot, as built:**

- Health's and the Violet app's file inputs, and the Violet app's download. Each needs a host picker or a manifest import/export command, which the Violet app's manifest already declares.
- Notes' shadow-root reach-in and its synchronous `pendingSave`.
- HTML mail, which can only be a host-owned element.

**Additions that would cover most "could" rows:**

- structural tags, including `header`, `nav`, `code` and `dl`;
- `dir`, scoped ids for `aria-labelledby` and `for`, and `tabindex` limited to 0 and -1;
- a controlled `value`, and `selectionStart`/`selectionEnd` in event payloads;
- `focus` and `setSelectionRange` commands, and a declarative `preventDefault` key list;
- forwarded lifecycle and visibility events;
- a token-only stylesheet or layout primitives;
- a token-scope element.

### Violet components for a builder draft

Violet has 81 elements, all in `foundations/fast-af/packages/violet-elements/src`. None uses `innerHTML`, `DOMParser`, `fetch` or `location`.

**The kit** gives a draft forms, buttons, badges, selects, switches, an empty state and a divider.

**What a draft would plausibly need next,** none of which loads a URL:

- `violet-card`;
- `violet-tabs`;
- `violet-alert` and `violet-toast`;
- `violet-dialog` and `violet-confirm-dialog`;
- `violet-radio-group`;
- the date and time pickers;
- `violet-progress` and `violet-spinner`;
- `violet-text`;
- `violet-pagination`;
- a declarative subset of `violet-data-grid`. Its `columns` carry functions, which cannot cross `postMessage`.

**Keep off any remote list:**

- every `src` or `href`: `violet-image`, `violet-persona`'s `src`, `violet-breadcrumb-item`, `violet-message-media` and `violet-source-citation`;
- `violet-file-upload`;
- the grid's attachment and persona cells;
- the approval and tool-call cards, which can imitate the agent-approval UI;
- `violet-theme`.

Ten elements bind `style="…"` and would need `style-src-attr`; none is in the kit.

### Libraries

Each library was read from its published tarball. Sizes are from esbuild with `--minify`, then `gzip -9`.

| Package | Version (date) | Licence | Worker side | Host side | Allow-list | Fit |
| --- | --- | --- | --- | --- | --- | --- |
| `@remote-dom/core` | 1.12.1 (2026-10-30) | MIT | 17,325 B, of which the DOM polyfill is 15,104 B | `DOMRemoteReceiver` 2,459 B | Opt-in (`elements`); a channel left out means permissive; **`DOMRemoteReceiver` deprecated in 1.12.1** | Good policy design; too heavy in the worker; deprecated receiver; events are function proxies needing `@quilted/threads` (≈2.7 KB each side) |
| `@remote-ui/core` + `rpc` (+ `dom` 1.3.23) | 2.2.8 / 1.4.7 | MIT | 4,850 B | 3,328 B | Tags only, checked on the remote side; host properties unrestricted, `innerHTML` included | Poor |
| `@mcp-ui/client` | 7.1.1 (2026-05-09) | Apache-2.0 | n/a | n/a (React) | n/a | No: remote-dom was dropped after 6.1.0 (6.0.0 ran `new Function(code)` and an unrestricted receiver); 7.x renders MCP Apps HTML only |
| `@ampproject/worker-dom` | 0.36.0 (2025-06-27) | Apache-2.0 | 13,850 B | 4,549 B | Optional sanitizer hook only | No: it `fetch`es its own code, refused under `connect-src 'none'` |
| `comlink` | 4.4.2 | Apache-2.0 | 1,961 B | 1,961 B | n/a | Not needed for plain messages |

**Facts these results rest on**

- **Policies.**
  - `INNER_CSP` is at `endpoints/loam/packages/web/public/sandbox/proxy.js:12-13`. It has `script-src 'self' 'unsafe-inline'` and no `worker-src`, so workers fall back to `script-src`, and Chromium's console names that directive.
  - The copilot policy is `copilotFramePolicy` at `endpoints/loam/packages/deployment/src/frame-policy.ts:24-26`, mirrored in `desktop/src-tauri/src/site.rs:40`.
  - The candidate policy is `outsidePolicy` in `spike/p7-0a.test.ts:54-62`, mirrored in `site.rs` on the branch (`outside_policy`, `site.rs:51`).
- **M1 and M2 counts.**
  - Local counts are in `packages/web/test-results/p7-{chromium,firefox,webkit}.json` and in the desktop log's `P7RESULT win32 …` lines.
  - CI counts are the `P7RESULT` lines in the job logs: "Firefox suites" (job 145638018434), "WebKit suites" (job 145638018366), "Desktop on Linux" (job 145637990676) and "Desktop on Windows" (job 145637990655).
- **Firefox and loopback.** Firefox sent no STUN to a loopback server, on Windows and Linux alike. Its gathering completed in 28 ms with host candidates only. To the LAN address it sent 6 STUN requests and 5 checks.
- **macOS WebKit** showed the page no candidates, most likely WebKit's ICE candidate filtering without capture permission (not checked further). It still sent 5 binding requests to the STUN server, from the view and from the copilot frame. It sent no checks to the made-up peer.
- **The Windows WebKit build** has no `RTCPeerConnection` at all, so it says nothing about Safari.
- **`webrtc 'block'`.**
  - Chromium 159 and WebKit 27.2 log it as unrecognized. Firefox 159 is silent.
  - No engine changed a single count, which agrees with D185's record.
  - E2's tripwire case (`apps/view.test.ts`) ran green in the same Firefox and WebKit jobs.
  - Phase 6's P6-D3 probe in the same desktop jobs recorded `WebRTC probe in a desktop view on linux: refused: ReferenceError: Can't find variable: RTCPeerConnection` and `… on win32: offer`.
- **WebKitGTK's user agent** reads `Version/60.5 Safari/605.1.15`. On `loam://` the shell's probe could not set a cookie, so a cookie was not part of that column's M3 shell state.
- **The M3 frame on the desktop.**
  - It runs under `outside_policy` from `site.rs`, both on `loam-sandbox://` and on Windows' `http://loam-sandbox.localhost`.
  - Unlike phase 5's S1, `'self'` is never used: the path is named on the sandbox origin.
  - On WebView2, WebKitGTK and WKWebView the worker had no `__TAURI_INTERNALS__`, and fetches to `http://ipc.localhost/…` and `ipc://localhost/…` were refused.
- **macOS WKWebView against Playwright's macOS WebKit.**
  - WKWebView in the app showed the page 1 host mDNS candidate, where Playwright's WebKit 27.2 showed 0.
  - WKWebView sent 52–57 connectivity checks to the made-up peer, where Playwright's WebKit sent none.
  - So the app's webview is the more open of the two. The macOS WebKit web column understates it.
  - The results are the `P7RESULT darwin …` lines in job 145652586967's log, from the step "WKWebView frame-to-IPC barrier (D153 and P6-D4)".
  - The same step's `barrier.test.ts` still passed beside the spike.
  - On `loam://` the shell could not set a cookie, as on WebKitGTK.
- **Styles.**
  - FAST adopts each element's styles as a constructed sheet (`fast-element/src/components/element-controller.ts:1112-1150`), so the kit needs no `style-src` at all.
  - Only the `<link rel=stylesheet>` for the theme needs `style-src <path>`, and the bare variant shows it refused while the kit still renders.
  - Fonts: `font-src data:` matches D62's amendment. No `data:` font face was handed to the frame in this spike. The computed `font-family` reads Inter, but which face actually rendered was not checked.
- **The renderer's attribute lists** come from `foundations/fast-af/packages/violet-elements/src/<name>/violet-<name>.ts`. `KIT_ELEMENT_NAMES_V1` is at `endpoints/loam/packages/sdk/src/index.ts:801-816`.

**Not measured, and why**

- **In macOS WKWebView:**
  - a real (driver) click, since there is no driver;
  - the console, so whether WKWebView logs `webrtc` as unrecognized is not known; the counts show it is not honoured.
- **Linux Playwright WebKit (GTK).** It is below Loam's support floor (D174). The desktop's WebKitGTK column is the real webview instead.
- **Chromium on Linux.** The Chromium jobs' shards (`test/browser/shards.ts`) were left as they are, so the spike ran in Chromium only on Windows.
- **Firefox and WebKit are the same engine on Windows and their CI hosts.** WebView2 shares Chromium's results.
- **Not probed:**
  - whether a nested `blob:` worker has `RTCPeerConnection`, though no dedicated worker has one;
  - `navigator.serviceWorker.register` from the worker: Firefox and WebKit expose `navigator.serviceWorker` there; Chromium and WebView2 do not;
  - `SharedWorker`, which is absent in every worker;
  - what an `<iframe>` the renderer refused would have done.
- **WebRTC through a TURN server or over TCP.** Only UDP STUN and host candidates were counted. A TURN relay would only widen the gap M1 already shows.
- **Real apps on the renderer.** Coverage is a code survey, not a port. The prototype renders one sample app.

## Recommendations

**The outside-view frame policy (D189).** Take the copilot's policy, name the frame's own path, and add nothing else:

```
default-src 'none'; script-src <sandbox>/sandbox/outside/; worker-src blob:; connect-src 'none'; font-src data:; frame-ancestors <shell>
```

- **Prefer no `style-src` at all.** The kit styles itself through adopted sheets. Adopt the theme from the frame's bootstrap as a constructed `CSSStyleSheet`, as the shell already does (`chrome/src/theme.ts:32-38`), instead of linking it. If a `<link>` is kept, use `style-src <path>` only, never `'unsafe-inline'`.
- **Never add `'unsafe-eval'`, `img-src`, `media-src` or `frame-src`.** Those, together with the renderer's no-URL rule, are what keep a beacon out.
- **Make the boundary the worker, not the frame document.** M2 shows that a frame document under this kind of policy still has WebRTC in Chromium, Firefox, WebKit, WebView2 and WKWebView, and `webrtc 'block'` is honoured nowhere. So:
  - the frame runs only first-party code;
  - the renderer never creates an element that runs script, loads a URL or embeds a frame;
  - a test asserts that the author's code runs only inside the worker.
- **Serve the policy as a header from both hosts,** as the copilot's is: `frame-policy.ts` on the web and `site.rs` on the desktop. Give it P5-A2's style of conformance case per engine, using this spike's M3 probes (zero listener hits, zero STUN or peer packets) as the gate.
- **Keep D185's frame for first-party views.** Re-run E2's tripwire per engine and give D189's "under `webrtc 'block'` instead" branch no date, since no engine honours the directive.

**The renderer: write our own.** The prototype's two sides are 0.9 KB and 1.9 KB gzipped, against remote-dom's 17.3 KB in the worker. It also gets these properties without opt-in:

- a closed list per tag;
- events as plain messages, with no function proxies;
- no URLs at all.

remote-dom's only DOM receiver with a policy is deprecated, and that policy is opt-in. MCP-UI has dropped remote-dom. worker-dom cannot run under `connect-src 'none'`.

**Borrow from remote-dom, with its MIT notice:**

- its record shape (insert, remove, update text, update property with a kind), so that a later switch stays possible;
- whole-subtree validation before construction;
- its blocked-name list and `on*` guard, as defence in depth.

**Grow the allow-list from the survey's additions,** in this order:

1. structural tags, `dir`, scoped ids and `tabindex`;
2. a controlled `value`, and `focus` and selection commands;
3. `violet-card`, `violet-tabs`, `violet-alert`/`violet-toast` and `violet-dialog`;
4. host-mediated file import and export;
5. a declarative grid subset.

Keep off every element that takes `src` or `href`, `violet-file-upload`, the approval and tool cards, and `violet-theme`.
