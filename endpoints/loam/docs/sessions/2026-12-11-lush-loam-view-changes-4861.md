# A mounted view hears that its app changed

- Date: 2026-12-11
- Area: phase 5, the mounted `ui://` slot (9.3, T32)
- Issue: [#4861](https://github.com/lushly-dev/afd/issues/4861), in part
- Branch: `lush/loam-view-changes-4861`

The third of D239's steps, for changes made through Loam: when the copilot, another agent or the
person elsewhere in the shell changes an app, the app's own open page is told, and reads its data
again through its tools.

What was built (9.3's amendment for #4861):

- **The notice.** `host-context-changed` with `dev.loam/eventsChanged: { kinds: ['mount-mutated'] }`,
  the wakeup a view app already gets. It says that something changed and nothing of what.
- **The source.** The bus's `watch` reads each journal entry as the page appends it, through the
  projection `event-list` uses, so a task's completion and a confirmed call count. It needs no
  event table, so it works on a hosted page, which has none.
- **The bounds.** The slot's instance and scope alone, not the view's own calls, and nothing once the
  slot drops or its person leaves.

Verified: kernel units (`late/mounted-view-calls.test.ts`, `late/events.test.ts`), and Chromium,
where an agent adds a picture and the open view lists it.

Follow-up: a change made outside Loam (an agent that runs the app's server itself) needs the server
to announce it. AFD's server sends no resource notifications, so #4861 stays open for that.
