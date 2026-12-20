# Quickstart: build a repository app

Reader: **Author**. This walkthrough starts in an empty directory outside Loam's source tree, scaffolds a native app, adds a state-changing command and input schema, verifies determinism with `createAppTestKernel` and `replay()`, builds and packs the app, writes a minimal static deployment, and executes the packed command.

Every app starts on Loam's **console** composition as its first UI (omitting `[ui]` until a custom surface earns its place).

## Prerequisites

While `@lushly-dev/loam-*` packages remain `private: true` (quarantined), export two paths from your built AFD workspace and put the built `loam` CLI on `PATH`:

- `LOAM_PACKAGES` — absolute path to `endpoints/loam/packages` (built with `pnpm -F "@lushly-dev/loam-cli..." -F "@lushly-dev/loam-testing..." build`, which compiles `loam-cli`, `loam-sdk`, `loam-kernel`, and `loam-testing`).
- `LOAM_WEB_DIST` — absolute path to `endpoints/loam/packages/web/dist` (built with `pnpm -F "@lushly-dev/loam-web..." -F "!@lushly-dev/loam-host" build`).

In an offline environment (such as CI or a clean sandbox with no registry access), set `LOAM_TOOLCHAIN_SETUP` to a helper that symlinks `node_modules` from your workspace, or run `pnpm --dir ./ledger install --offline` against a pre-populated store. Either way, the first `pnpm --dir ledger <script>` may print a short offline install (`Packages: +N`) before it runs the script: pnpm is completing the linked tree from its store, and nothing is downloaded from a registry.

## 1. Scaffold the app outside Loam

Run `loam app new` in an empty directory. `--dep-spec` points the generated `package.json` at your built workspace packages:

<!-- guide-run -->
<!-- guide-expect: "success": true -->
```sh
loam app new ledger --kind native --dep-spec "link:${LOAM_PACKAGES}/{unit}"
```

Install or link the app's dependencies (`vite`, `vitest`, `typescript`, `@types/node`, and `@lushly-dev/loam-*`):

<!-- guide-run -->
```sh
if [ -n "${LOAM_TOOLCHAIN_SETUP:-}" ]; then
  "$LOAM_TOOLCHAIN_SETUP" ./ledger
else
  pnpm --dir ./ledger install --offline
fi
```

`loam app new` wrote a version 5 manifest (`ledger/loam-app.toml`), a starter handler (`ledger/src/app.ts`), a JSON Schema (`ledger/schemas/ledger-ping.input.json`), and a Vitest suite (`ledger/test/app.test.ts`).

The manifest's top-level `description` is a placeholder (`"The Ledger app; describe what it is for."`). `loam app check` does not flag it, but people and agents read it to decide what the app is for, so replace it with one sentence of your own before you publish.

## 2. Add a state-changing command and input schema

Add the `store` and `clock` grants and two commands — `ledger-entry-add` (mutating, `effects = ["store-write"]`) and `ledger-entry-list` (read-only, `effects = ["inspect"]`) — along with closed JSON Schemas (`additionalProperties: false`). Valid `effects` values are `"inspect"` (read-only), `"store-write"`, `"plugin-state"`, and `"external"`. Start each command's `description` with a standard action verb (such as `Creates`, `Lists`, `Updates`, `Deletes`, or `Retrieves`) so `loam app check`'s surface-quality check passes with zero warnings. Use `context.now()` (provided by the `clock` grant, returning epoch milliseconds) instead of `Date.now()` so `replay()` stays deterministic. `defineApp` types `handlers` as `Record<string, AppCommandHandlerV1<never>>` so each handler can explicitly annotate its `input` parameter without a cast.

A handler returns `success(data, { reasoning })` or `failure({ code, message, suggestion })`, both exported by `@lushly-dev/loam-sdk`. Give every failure a `SCREAMING_SNAKE_CASE` `code` and a `suggestion` that tells the caller what to do next; `ledger-entry-add` below refuses a duplicate label that way.

The handler's second argument, `AppCallContextV1`, carries what the manifest's grants allow, each optional because a deployer can withhold a grant:

- `context.now()` (grant `clock`): the current time in epoch milliseconds.
- `context.random()` (grant `random`): a number in `[0, 1)`, like `Math.random()`.
- `context.store` (grant `store`): the app's scoped key-value store, with `get(key)`, `put(key, value)`, `delete(key)` and `list(prefix)`.

`loam app check` also scores each input schema's complexity and warns (`SURFACE_SCHEMA_COMPLEXITY`) at a score of 13 or more; a command that declares `examples` gets an informational finding instead. The score counts 1 per property, 3 per level of nesting (the top-level object is level 1), 5 per union (`anyOf`/`oneOf`), 2 per `allOf`, 1 per `enum`, 2 per `pattern`, 1 per bound (`minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`), and up to 4 more for the share of optional properties. A flat schema with four bounded properties can reach 13: drop bounds the handler does not need, or split the command.

<!-- guide-run -->
```sh
cat <<'EOF' > ledger/schemas/ledger-entry-add.input.json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "label": { "type": "string", "minLength": 1, "maxLength": 120 },
    "cents": { "type": "integer", "minimum": 1 }
  },
  "required": ["label", "cents"],
  "additionalProperties": false
}
EOF

cat <<'EOF' > ledger/schemas/ledger-entry-list.input.json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
EOF

cat <<'EOF' >> ledger/loam-app.toml

[[grants]]
name = "store"
reason = "Persists ledger entries in the app's scoped store."

[[grants]]
name = "clock"
reason = "Stamps each ledger entry with a deterministic timestamp."

[[commands]]
name = "ledger-entry-add"
title = "Add an entry"
description = "Creates a labeled ledger entry in cents."
category = "ledger"
effects = ["store-write"]
input_schema = "schemas/ledger-entry-add.input.json"

[[commands]]
name = "ledger-entry-list"
title = "List entries"
description = "Returns all recorded ledger entries and their total in cents."
category = "ledger"
effects = ["inspect"]
input_schema = "schemas/ledger-entry-list.input.json"
EOF

cat <<'EOF' > ledger/src/app.ts
import { type AppCallContextV1, defineApp, failure, success } from '@lushly-dev/loam-sdk';

interface LedgerEntry {
  label: string;
  cents: number;
  recordedAt: number;
}

const ENTRIES_KEY = 'entries';

export default defineApp({
  sdk: 1,
  handlers: {
    'ledger-ping': async () => success({ pong: true }, { reasoning: 'The app is loaded.' }),
    'ledger-entry-add': async (
      input: { label: string; cents: number },
      context: AppCallContextV1
    ) => {
      const existing = (await context.store?.get<LedgerEntry[]>(ENTRIES_KEY)) ?? [];
      if (existing.some((entry) => entry.label === input.label)) {
        return failure({
          code: 'LEDGER_ENTRY_EXISTS',
          message: `An entry labeled ${input.label} already exists.`,
          suggestion: 'Choose a different label, or call ledger-entry-list to see existing entries.',
        });
      }
      const entry: LedgerEntry = {
        label: input.label,
        cents: input.cents,
        recordedAt: context.now?.() ?? 0,
      };
      const entries = [...existing, entry];
      await context.store?.put(ENTRIES_KEY, entries);
      return success({ entry, count: entries.length }, { reasoning: `Recorded ${input.label}.` });
    },
    'ledger-entry-list': async (_input: Record<string, never>, context: AppCallContextV1) => {
      const entries = (await context.store?.get<LedgerEntry[]>(ENTRIES_KEY)) ?? [];
      const totalCents = entries.reduce((sum, entry) => sum + entry.cents, 0);
      return success({ entries, totalCents }, { reasoning: `Listed ${entries.length} entries.` });
    },
  },
});
EOF
```

## 3. Test with `createAppTestKernel` and `replay()`

Always import `@lushly-dev/loam-testing` **before** importing your app module so the test kit's global custom element registry watch can fail closed if top-level code touches the DOM (`APP_GLOBAL_ELEMENT`). Update `ledger/test/app.test.ts` to test both commands and the duplicate refusal, and to verify replay determinism. As in the scaffold's test, each case checks `(await replay()).report.diverged` and then calls `kernel.dispose()`:

<!-- guide-run -->
<!-- guide-expect: 2 passed -->
```sh
cat <<'EOF' > ledger/test/app.test.ts
import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { describe, expect, it } from 'vitest';
import definition from '../src/app.js';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

describe('ledger', () => {
  it('answers ping and replays deterministically', async () => {
    const manifest = await readAppManifest(APP_DIR);
    const { kernel, replay } = await createAppTestKernel({ manifest, definition });
    const result = await kernel.call('ledger-ping');
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ pong: true });
    expect((await replay()).report.diverged).toBe(false);
    await kernel.dispose();
  });

  it('records and lists ledger entries deterministically', async () => {
    const manifest = await readAppManifest(APP_DIR);
    const { kernel, replay } = await createAppTestKernel({ manifest, definition });

    const added = await kernel.call('ledger-entry-add', { label: 'Coffee beans', cents: 1450 });
    expect(added.success).toBe(true);

    const duplicate = await kernel.call('ledger-entry-add', { label: 'Coffee beans', cents: 99 });
    expect(duplicate.success).toBe(false);
    expect(duplicate.error?.code).toBe('LEDGER_ENTRY_EXISTS');
    expect(duplicate.error?.suggestion).toBeTruthy();

    const listed = await kernel.call<{ entries: Array<{ label: string; cents: number }>; totalCents: number }>(
      'ledger-entry-list',
      {}
    );
    expect(listed.success).toBe(true);
    expect(listed.data?.totalCents).toBe(1450);
    expect(listed.data?.entries[0]?.label).toBe('Coffee beans');

    expect((await replay()).report.diverged).toBe(false);
    await kernel.dispose();
  });
});
EOF

pnpm --dir ledger test
```

## 4. Typecheck, build, check, and pack the app

Typecheck the app, compile `dist/native.js` using the scaffold's `build` script (`vite build` from local `node_modules/.bin`), validate the manifest and built files with `loam app check`, and create a self-contained packed directory with `loam app pack`:

<!-- guide-run -->
<!-- guide-expect: "success": true -->
<!-- guide-expect: No refusal, and 0 warnings. -->
```sh
pnpm --dir ledger typecheck
pnpm --dir ledger build
loam app check ledger
loam app pack ledger --out ledger/dist/package
```

## 5. Write a minimal deployment and build the static site

Create `loam.deployment.toml` referencing the packed app, validate it with `loam deployment check`, and materialize the static site with `loam deployment write --host static`:

<!-- guide-run -->
<!-- guide-expect: "success": true -->
```sh
cat <<'EOF' > loam.deployment.toml
deployment_version = 4

[workspace]
id = "demo"
name = "Demo"

[host]
kind = "static"

[identity]
mode = "local"

[apps.ledger]
app = "ledger"
package = "./ledger/dist/package"
order = 10
EOF

loam deployment check loam.deployment.toml
loam deployment write \
  --config loam.deployment.toml \
  --dist "$LOAM_WEB_DIST" \
  --out dist/site \
  --host static
```

## 6. Boot the static site and run the packed command

Serve `dist/site` on `127.0.0.1`, check that it answers `index.html`, its shell module script, `deployment.json`, `apps/ledger/app-manifest.json`, and `apps/ledger/dist/native.js`, then boot the bundle **exactly as served** (the response body, imported from a `data:` URL, which works because the built native bundle has no imports of its own) through `createAppTestKernel` and run `ledger-entry-add` and `ledger-entry-list`, the same commands Loam's Console invokes:

<!-- guide-run -->
<!-- guide-expect: Coffee beans -->
```sh
node --input-type=module -e '
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const siteDir = resolve("dist/site");
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const target = normalize(join(siteDir, pathname === "/" ? "index.html" : pathname));
  if (target !== siteDir && !target.startsWith(siteDir + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(target);
    res.writeHead(200).end(body);
  } catch {
    res.writeHead(404).end();
  }
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;
const htmlRes = await fetch(`${base}/`);
if (!htmlRes.ok) throw new Error(`Expected 200 for /, got ${htmlRes.status}`);
const html = await htmlRes.text();
const scriptMatch = /<script[^>]+src="([^"]+)"/.exec(html);
if (!scriptMatch) throw new Error("Expected a shell script tag in index.html");
const scriptUrl = new URL(scriptMatch[1], `${base}/`).href;
const scriptRes = await fetch(scriptUrl);
if (!scriptRes.ok || (await scriptRes.text()).trim().length === 0) {
  throw new Error(`Expected non-empty shell bundle at ${scriptUrl}`);
}
const projection = await (await fetch(`${base}/deployment.json`)).json();
const manifest = await (await fetch(`${base}/apps/ledger/app-manifest.json`)).json();
const bundleRes = await fetch(`${base}/apps/ledger/dist/native.js`);
const bundle = bundleRes.ok ? await bundleRes.text() : "";
if (bundle.trim().length === 0) {
  throw new Error("Expected packed native.js over HTTP");
}
server.close();
server.closeAllConnections();

if (!projection.apps.some((app) => app.instance === "ledger")) {
  throw new Error("Expected ledger in deployment.json");
}

const { createAppTestKernel } = await import(
  pathToFileURL(resolve("ledger/node_modules/@lushly-dev/loam-testing/dist/index.js")).href
);
const { default: definition } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}`
);

const { kernel, replay } = await createAppTestKernel({ manifest, definition });
await kernel.call("ledger-entry-add", { label: "Coffee beans", cents: 1450 });
const listed = await kernel.call("ledger-entry-list", {});
await replay();
await kernel.dispose();
console.log(JSON.stringify(listed.data));
'
```

To try the same commands interactively in a browser, serve `dist/site` with any static file host configured for SPA fallback (see [Deploying Loam](deploy.md#1-static-site---host-static)), open the site, pick **Ledger** in the rail, and run **Add an entry** and **List entries** from the app's Console.

## Next steps

- Compare worker views, frame views, native apps, and mounted servers in [App kinds](app-kinds.md).
- Add custom surfaces and Violet components in [Surfaces and compositions](surfaces-and-compositions.md).
- Add document types or automations in [Documents and automations](documents-and-automations.md).
- Explore test options and affordance grading in [Testing and affordance grading](testing-and-affordance.md).
