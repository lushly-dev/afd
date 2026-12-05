# Phase 7 specification draft, with D189's measurements

- Area: `phase 7, builder`

Wrote the [phase 7 specification](../phases/7-builder/spec.md), starting from D189, and took the three
measurements D189 requires before its approval
([section 0](../phases/7-builder/spec.md#0-measurements-before-approval-d189)):

- **WebRTC.** In Chromium 159, Firefox 159 and WebKit 27.2, a view's frame and the copilot frame each sent STUN
  packets to a listener the test chose; no dedicated worker had `RTCPeerConnection`, in either the copilot's shape
  or a draft's. WebView2 157 and WebKitGTK 2.52.6 agree, from the latest desktop runs. WKWebView had no probe: the
  macOS barrier test now records one, and on this pull request's run it made an offer from the proxy, the view
  frame and the copilot frame, with no `RTCPeerConnection` in the worker.
- **The renderer's size.** A prototype renderer is 4,036 bytes minified, 1,734 gzip; the 11 Violet kit elements it
  draws are 146,004 and 33,310. `@remote-dom/core` 1.12.1 needs a 15.8 KB gzip DOM polyfill in each worker.
- **Kit coverage.** All 11 Violet kit elements rendered and were driven from a worker in three engines, under a
  policy with no `style-src`, and six forbidden things were refused.

A trust review and a general review of the first draft each said "revise". The revision answers all their
blockers ([Review 2026-12-05](../phases/7-builder/spec.md#review-2026-12-05)):

- worker apps are chosen by the app record's `source`;
- the builder is a copilot profile, not a specialist;
- every worker app is a taint source, and its store is kept per artifact and person;
- manifest version 5 adds `[view] runtime`;
- the draft and publication states are two fields;
- team publication is a human command of its own.

Seven narrower re-checks followed, each closing a path around the taint rule of 3.7 until its manifest and preview rules became allow-lists. The pull request's two-model review (Opus 5.5 and GPT-6.2 Astra) then had the 13 jobs written as scenario files, checked with all 25 drafted commands covered, and fixed the command contracts it found.

The coordinator approved the specification the same day, relaying the owner through Focus, with Q1 to Q6
answered as recommended. D190 to D199 are decided; the architecture's builder row, command list, "App artifact
and lifecycle", "Building inside the shell", "Isolation", glossary and phase 7 row, and phase 1's section 12
table, now carry them. Phase 7's epic is [#4314](https://github.com/lushly-dev/afd/issues/4314), under #1541, with #887 and #888 moved under it. Not done: the
implementation, which starts at step 1.
