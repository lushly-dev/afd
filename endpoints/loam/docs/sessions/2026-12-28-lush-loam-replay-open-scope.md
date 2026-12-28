# A replayed document-open answers as the live one did

- Date: 2026-12-28
- Area: every other area
- Pull request: on `lush/loam-replay-open-scope`, for [#6223](https://github.com/lushly-dev/afd/issues/6223)

[#6223](https://github.com/lushly-dev/afd/issues/6223) says a replay of a `document-open` that switches project
answers without `scope`, where the live call answers with the project it left and the one it went to. Its first step
was to write the failing tests and confirm the cause before changing anything.

- **The page's own call: already fixed on main.** `document-open` no longer reads the switch from `scope.seen`, which
  only a live call fills. Since [#6078](https://github.com/lushly-dev/afd/issues/6078)'s step 2 (97964d22c5,
  2026-12-28) it computes it from the state, so a replay answers the same. That commit's session record names the
  fault, but no test replayed such a call. `kernel/src/documents/editor-commands.test.ts` now opens a document from one
  project in another, from a project in the workspace and within one project, then replays the journal. Each entry
  must match, and the `document-open` must run again rather than be answered from its entry. With the answer read from
  `scope.seen` again, the first two failed at the replay's comparison; the third, with no switch, passed either way.
- **A server's call: fixed here.** The review found the opposite case. `replayKernel` marked every replayed call as
  `run`'s, a server's (`mcp`) too, though a server's call has no mark live. So a server's `document-open` into another
  project, which switches nothing live, switched the screen in a replay and answered with `scope`. The replay now
  leaves a server's call unmarked, as it ran. `kernel/src/mcp-scope.test.ts` replays one in both MCP modes; without the
  change it diverged at `data.scope: added`. The whole kernel suite passes with it.
- **Left: a call made while the URL's scope is pending.** A reload whose URL names a project other than the saved one
  enters it in memory, unjournaled until the chrome's stage B `scope-set` (phase 2 specification, 6.3). A
  `document-open` made before then switches nothing live, and a replay, starting from the saved scope, switches.
  Fixing it changes when stage A's choice is journaled, so it is
  [#6412](https://github.com/lushly-dev/afd/issues/6412), with its reproduction.
- **Size.** No shipped code changes. The only source change is in `kernel/src/testing.ts`, the package's `./testing`
  entry point, which tests, the chrome's specimens and its session recorder import. It is outside the production
  bundle, so no bundle moves and no limit is touched.

Verified on 2026-12-28 on main a1bc866aaa with the kernel's whole suite.
