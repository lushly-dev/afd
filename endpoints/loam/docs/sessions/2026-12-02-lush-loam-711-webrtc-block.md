# WebRTC from a view, the owner's decision (#711)

- Date: 2026-12-02
- Area: phase 1, app contract (sandboxed views)
- Branch: `lush/loam-711-webrtc-block` ([#711](https://github.com/lushly-dev/afd/issues/711), under [#1545](https://github.com/lushly-dev/afd/issues/1545))

Recorded the owner's decision of 2026-11-26 as D185: a sandboxed view may reach WebRTC while every
view is first-party, and revisiting it gates outside developers deploying views
([#3323](https://github.com/lushly-dev/afd/issues/3323), now named in STATUS.md's phase 7 row).
Cleared the stale "open with the owner" records in STATUS.md, phase 1's follow-ups, phase 2's
inherited questions and phase 6's table.

`webrtc 'block'` was tried in both view policies (`INNER_CSP` in `web/public/sandbox/proxy.js` and
`proxy.html`'s) and dropped, as the owner's answer provides: on 2026-12-02 Chromium and WebKit logged
`Unrecognized Content-Security-Policy directive 'webrtc'.` as a console error for every view, and
`web/test/browser/apps/view.test.ts` failed 7 of 45 in Chromium (45 without it) and 11 of 45 in
Windows WebKit (8 without it); Firefox passed 45. No code changes. The desktop's `view.test.ts` was
not run, since no policy changes; `site.rs` and `host/src/headers.ts` carry neither view policy.
