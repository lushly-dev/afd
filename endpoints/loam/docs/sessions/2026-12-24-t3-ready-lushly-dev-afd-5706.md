# A copilot chunk that did not load is asked for again

- Date: 2026-12-24
- Area: phase 5, bus, copilot and mounted servers
- Pull request: from `t3/ready-lushly-dev-afd-5706`

When the web host's `copilot` chunk fails to load, the next turn, panel or draft grading asks for it again. Before, one
failed load failed every later turn until the person reloaded the page
([#5706](https://github.com/lushly-dev/afd/issues/5706)).

- **A panel that subscribed during the failed load** hears the turn that loads the chunk: its subscription is kept and
  made before that turn starts.
- **A change of person** forgets the kept subscriptions, and no longer leaves a failed load's rejection unhandled.

Verified on 2026-12-24 on Linux by `packages/web/src/copilot-lazy-retry.test.ts`, with a stand-in loader. Whether a
browser fetches a failed module again is up to its engine; no blocked request was tried in one.
