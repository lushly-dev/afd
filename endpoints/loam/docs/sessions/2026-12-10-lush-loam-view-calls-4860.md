# A mounted view calls its own app, and hands it a picture

- Date: 2026-12-10
- Area: phase 5, the mounted `ui://` slot (9.3, T32)
- Issues: [#4860](https://github.com/lushly-dev/afd/issues/4860),
  [#4893](https://github.com/lushly-dev/afd/issues/4893)
- Branch: `lush/loam-view-calls-4860`

The second of D239's three steps: an app's own page, shown through its mounted server's `ui://`
view, can now run that app's commands and give it a picture the person chose or the page drew.
Hearing changes is #4861.

What was built (9.3's amendment for #4860):

- **The route.** The slot's broker answers `tools/call` for its own instance alone, named as the
  server names its tool, and only when the deployer exposes it to the person. The kernel runs it
  as the person's own call with `caller` the instance and `surface: 'view'`, so scope, pins, rate,
  input limit, approvals and the journal hold as for a view app.
- **A file.** An argument the tool's schema marks `x-mcp-file` (MCP's draft for file inputs) takes
  `{ mimeType, data }`: the asset read's five image types, checked by signature, 8 MiB for one
  call. The kernel gives the file its own id and name, so no name or path of the view's reaches
  the app, and keeps the bytes out of the input, the gates and the journal. They rejoin the call
  only as it is sent.
- **The limits.** A `tools/call` from the slot may be 12 MiB, ten over `messageBytes` in 10
  seconds, eight calls at once. The desktop's lane takes a call of that size. A server's `413` now
  says `REQUEST_TOO_LARGE` on every lane instead of "cannot be reached".
- **The person.** The slot is bound to who opened it, so it answers nothing from the moment they
  sign out, not from when the shell has settled that (#4893, found in #4859's review). An open
  whose person leaves while the view loads fails `SESSION_CHANGED` and gives no slot.
- **A plain MCP server's view** gets its tool's own `content` and `structuredContent`; every other
  caller of that tool still gets `{ content }` alone.

Verified: kernel units over a whole kernel (`late/mounted-view-calls.test.ts`), a replay of the
journaled call, the desktop's Rust lane, and Chromium, where a file picked in the view and a mask
drawn on its canvas reach the app and one is read back by the app's id.

Follow-ups:

- An AFD server over HTTP takes 1 MiB unless its app sets `maxBodyBytes`; an app that takes
  pictures sets it.
- The hosted relay keeps its own body limits, so a larger picture is refused there.
- `desktop/test/mounted-view.test.ts` (the WebDriver half) was updated but not run here.
