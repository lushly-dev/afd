# Testing and affordance grading

Reader: **Author**. `@lushly-dev/loam-testing` boots a headless Loam kernel in Node.js for fast, deterministic unit and contract testing of `native`, `view/frame`, and `view/worker` apps, plus `gradeAffordance` to verify that AI agents pick the right commands from your manifest descriptions alone.

## 1. Import order and global registry protection

Always import `@lushly-dev/loam-testing` **before** importing your app module:

```ts
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import definition from '../src/app.js';
```

Importing `@lushly-dev/loam-testing` installs a watch on `globalThis.customElements`. If an app module defines a custom element at top level instead of inside `activate(context)` via `context.registry`, `createAppTestKernel` fails immediately with `APP_GLOBAL_ELEMENT`.

## 2. Booting a headless kernel (`createAppTestKernel`)

Pass the parsed manifest (`readAppManifest(appDir)`) and either `definition` (for `native` and `view/frame` apps) or `workerHandlers` (for v5 `view/worker` apps, which run in process over an in-memory `MessageChannel` via `openHandlerWorker`):

```ts
// Native or frame-view app
const { kernel, port, journal, replay } = await createAppTestKernel({
  manifest,
  definition,
  grants: ['store'],           // optional: test with a narrowed subset of manifest grants
  config: { limit: 50 },       // optional: deployment entry config
  scope: { project: 'alpha' }, // optional: creates project "alpha" and activates its scope
  agents: 'act',               // 'act' (default) or 'ask' (tests autonomy confirmation flow)
});

// Worker app ([view] runtime = "worker")
const workerEnv = await createAppTestKernel({
  manifest,
  workerHandlers, // the object passed to serveWorkerHandlers(...)
});
```

### Key options and rules

- **Determinism with `await replay()` and `kernel.dispose()`:** call `await replay()` at the end of every test that runs commands. It replays the recorded journal on a fresh kernel with the same stepping clock and seeded PRNG, throws on any divergence, and returns `{ report: { diverged: false, ... } }`. Always read time and randomness from `context.now()` and `context.random()`, never `Date.now()` or `Math.random()`. Call `await kernel.dispose()` (for example in `finally`) to close in-process worker channels and timers cleanly.
- **The test kernel's clock and randomness:** `context.now()` returns epoch milliseconds from a stepping clock that starts at 2026-01-01T00:00:00Z (`1767225600000`) and advances 1 ms on every reading, the kernel's own included, so assert the order of timestamps rather than exact values. `context.random()` returns a number in `[0, 1)` from a pseudo-random source seeded with the app's id, so the same calls give the same values on every run and in `replay()`.
- **Testing narrowed grants (`grants`):** pass a subset of grant names to verify that optional capabilities degrade cleanly when a deployer withholds a grant.
- **Testing agent autonomy (`agents: 'ask'`):** switch `agents` to `'ask'` and invoke commands through `kernel.agent.call(...)` to verify that mutating or destructive commands return `CONFIRMATION_PENDING` until the person approves them.
- **Mounted apps (`kind = "mounted"`):** `createAppTestKernel` refuses mounted manifests with `MOUNT_TRANSPORT_UNAVAILABLE` because no remote MCP transport runs in-process. Verify mounted manifests with `loam app check` and `loam app pack`, and test live mounts through a deployment or `.loam-plugin` integration test.

## 3. AFD YAML scenarios

In addition to Vitest suites, Loam apps follow AFD's Job-to-be-Done scenario model: write user and agent journeys as structured YAML scenarios asserting command inputs, `CommandResult` outputs, error codes, and `suggestion` fields before expanding the UI. Run scenarios alongside unit tests so contract regressions fail early without needing a browser.

## 4. Affordance grading (`gradeAffordance`)

Good command names, descriptions, and schemas let an agent choose the right tool on the first try without extra prompt engineering. Create `tests/affordance.json` in your app (scaffolded automatically by `loam app new --kind view --runtime worker`) listing natural-language prompts and the expected command name:

```json
{
  "prompts": [
    {
      "prompt": "Check whether the app is loaded and responding.",
      "expect": "tracker-ping"
    }
  ]
}
```

Pass the app's parsed manifest (`readAppManifest`), the `tests/affordance.json` text (or parsed object), and an `AffordanceModelV1` (a deterministic stub in offline CI, or a live model during authoring) to `gradeAffordance`, as the test that `loam app new --kind view --runtime worker` writes does:

```ts
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { gradeAffordance } from '@lushly-dev/loam-testing';

const root = new URL('..', import.meta.url);
const manifest = await readAppManifest(fileURLToPath(root));
const prompts = await readFile(new URL('./tests/affordance.json', root), 'utf8');
const graded = await gradeAffordance({ manifest, prompts, model: stubModel });

expect(graded.ok).toBe(true);
if (graded.ok) {
  expect(graded.affordance.grade).toBeGreaterThanOrEqual(graded.affordance.threshold);
}
```

When a model picks the wrong command or misses a required argument, tighten the command's `description`, `title`, or `input_schema` property descriptions rather than adding hidden system-prompt prose.
