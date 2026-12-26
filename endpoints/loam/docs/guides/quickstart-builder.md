# Quickstart: build an app in Loam's builder

Reader: **Author**. This walkthrough builds a v5 worker app from inside a running Loam shell with no local editor, no terminal, and no repository checkout, then exports it as a `.zip` package that builds and checks locally.

The builder produces sandboxed worker apps (`kind = "view"`, `runtime = "worker"`, manifest version 5). See the [Manifest reference](reference/manifest.md) for the exact `ARTIFACT_MANIFEST_KEYS` allow-list, the [Grants reference](reference/grants.md) for `ARTIFACT_GRANTS`, and the [Kit elements reference](reference/kit.md) for `WORKER_KIT_ELEMENT_NAMES_V1`.

## 1. Open the builder and create a draft

1. On Loam's rail, press the plus button (**New app**) after the apps. On a small screen it is in the bottom bar. To come back later to an app you are building, open the palette (**Ctrl+K** or **Cmd+K**) and choose **Open builder**: it lists your apps.
2. Focus lands in the **Title** input. Enter a short title (for example, **Shelf**) and press **Enter** or click **Create**.
3. The shell runs `app-create`, assigns a stable instance id, scaffolds a starter draft (`loam-app.toml`, `src/handlers.js`, `src/view.js`, `README.md`), and opens the builder stage on Revision 1.

The app runs in a project and outside one: the starter says `[app] scope_levels = ["workspace", "project"]`. In a project, the documents it makes are made there, where the others on that project find them. What it keeps in its own store is yours alone, and each project has its own.

**An app you made before apps ran in projects** still runs outside them alone. To let it run in projects, ask the builder. It then starts empty in each project, and what it kept until now is there when you open it outside one.

## 2. Write the manifest, handlers, and worker view

In a live builder session, describe what you want to the builder copilot (its system preamble includes `loam-sdk`, `loam-builder`, and `loam-design`'s worker-views rules). Behind the scenes, the copilot reads the current draft (`app-draft-read`), inspects available kit elements (`app-kit-list`), and writes changes atomically with `app-draft-write { expectedRevision, files }`.

A minimal stateful app adds the `store` grant and two commands (`<instance>-item-add` and `<instance>-item-list`) to `loam-app.toml`:

```toml
[[grants]]
name = "store"
reason = "Keeps the shelf items."

[[commands]]
name = "<instance>-item-add"
title = "Add an item"
description = "Add a named item to the shelf."
effects = ["store-write"]
input_schema = { type = "object", properties = { name = { type = "string", minLength = 1, maxLength = 80 } }, required = ["name"], additionalProperties = false }

[[commands]]
name = "<instance>-item-list"
title = "List items"
description = "Return every item currently on the shelf."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
```

Implement the handlers in `src/handlers.js` using `serveWorkerHandlers` from `@lushly-dev/loam-sdk/remote` (handler keys omit the `<instance>-` prefix):

```js
import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
  async 'item-add'(input, ctx) {
    const items = (await ctx.store.get('items')) ?? [];
    const next = [...items, { name: input.name }];
    await ctx.store.put('items', next);
    console.log(`Added ${input.name}`);
    return { success: true, data: { items: next } };
  },
  async 'item-list'(_input, ctx) {
    const items = (await ctx.store.get('items')) ?? [];
    return { success: true, data: { items } };
  },
});
```

Render the worker view in `src/view.js` with `connectWorkerView`, `h`, and `client` from `@lushly-dev/loam-sdk/remote`, using only elements in `WORKER_KIT_ELEMENT_NAMES_V1` and `RENDERER_ALLOW_LIST`:

```js
import { client, connectWorkerView, h } from '@lushly-dev/loam-sdk/remote';

connectWorkerView((root) => {
  const list = h('p', null, 'No items yet.');
  const refresh = async () => {
    const res = await client.call('item-list');
    const items = res.data?.items ?? [];
    list.setText(items.length ? items.map((i) => i.name).join(', ') : 'No items yet.');
  };
  const button = h('violet-button', { appearance: 'primary' }, 'Refresh');
  button.on('click', refresh);
  root.append(h('h1', null, 'Shelf'), button, list);
  void refresh();
});
```

## 3. Check the draft and fix findings

Click **Check** (`app-check`). The shell links `src/handlers.js` and `src/view.js`, validates the manifest against `ARTIFACT_MANIFEST_KEYS` and `ARTIFACT_GRANTS`, and enforces the worker static rules (no `eval`, no DOM/network globals, valid command names).

- If a finding appears — for example, requesting a disallowed grant such as `http` (`APP_GRANT_REFUSED`), or using a disallowed manifest key such as `confirm_prompt` (`APP_MANIFEST_KEY_REFUSED`) — the stage lists each refusal with its code, file/key, and suggestion.
- Fix the draft with `app-draft-write` (or press **Ask the builder to fix**) and run **Check** again until the summary reads `Revision N passed its check`.
- **Preview** stays disabled (`aria-disabled="true"`) until the current revision passes its check.

## 4. Preview in the Console and View tabs

Click **Preview** (`app-preview`). Only a person's direct click or keypress confirms a preview; scripted clicks and agent calls cannot confirm it on your behalf. Pressed from the Files tab, it moves to View (or Console, when the app has no view); from Console, View or Export it keeps the tab you are on.

- The preview runs outside projects, also while one is open. You can try the app in a project once it is published.
- It has its own isolated store namespace (none of your data is exposed), and its handlers execute in a dedicated worker inside a `sandbox="allow-scripts"` frame on the deployment's `sandbox_origin`.
- **Console tab:** choose `<instance>-item-add`, type `Oats` into the `name` input field (or toggle **Edit as JSON** to supply `{"name": "Oats"}`), and press **Run**. Confirm the result reports succeeded, then run `<instance>-item-list` and confirm `"Oats"` appears.
- **View tab:** switch to **View** to confirm your worker view renders on the sandbox origin and reflects the preview state.
- **Logs:** `app-draft-log-list` returns console output from the worker (such as `Added Oats`) and any renderer refusals.
- **Files tab:** inspect the draft files read-only. To change one, press **Ask the copilot** beside **Preview** (when the deployment has a copilot): it opens the copilot's panel with focus in its message field, and the copilot works on the app the stage shows. Writing a new revision or leaving the builder ends the running preview.

## 5. Publish to self

When the preview behaves as expected, publish the checked revision for your own workspace use: press **Publish** beside **Preview**, write what changed in **Changelog**, and press **Publish version** (`app-publish { artifact, revision, changelog }`). Publish stays disabled until the revision passes its check. An agent calls `app-publish` itself; the stage's line under the app's title shows the `artifact` id (`art_…`) and revision it takes.

- `app-publish` installs the immutable version for you alone. It keeps your real data apart from the preview's, and apart for each project.
- Open the published app or call `<instance>-item-add` and `<instance>-item-list` (without `{ copy: 'preview' }`) to verify your real data persists. In a project, both work on that project's data, and documents it makes are made there. Outside one, they work on what it keeps there.
- Use `app-version-list` to inspect published versions and `app-version-restore` to restore an earlier version into the draft.

## 6. Export and build locally

Open the **Export** tab (or press **Promotion steps** to jump straight to the export and promotion checklist):

1. Select either the current draft or a published version in **What to export**. The newest published version is chosen first, when there is one.
2. Click **Download .zip** (backed by `app-export`). The browser downloads `<instance>-v1.zip` (or `<instance>-draft-rN.zip`) containing `loam-app.toml`, `src/handlers.js`, `src/view.js`, `vite.config.js`, `package.json`, and `README.md`.
3. Unpack the `.zip`. While `@lushly-dev/loam-sdk` remains `private: true` (quarantined, D112), the exported `package.json` declares `"@lushly-dev/loam-sdk": "*"` as a peer dependency; link `@lushly-dev/loam-sdk` and local `vite` offline from your built AFD workspace (`LOAM_PACKAGES`, built with `pnpm -F "@lushly-dev/loam-cli..." -F "@lushly-dev/loam-testing..." build`), then run `pnpm build` and validate with the built `loam` CLI:

<!-- not-run: requires a .zip exported from a running Loam builder session (verified end-to-end by P8-G4 in endpoints/loam/packages/web/test/browser/apps/builder-guide.test.ts) -->
```sh
unzip <instance>-v1.zip
cd <instance>
node "$LOAM_PACKAGES/cli/scripts/link-offline-toolchain.mjs" .
pnpm build
node "$LOAM_PACKAGES/cli/bin/loam.mjs" app check .
```

The end-to-end browser walkthrough (create, write, failing check + fix, preview console & view, publish to self, live command call, `.zip` download, offline `vite build` and `loam app check`) is continuously verified by `P8-G4` in `endpoints/loam/packages/web/test/browser/apps/builder-guide.test.ts`.
