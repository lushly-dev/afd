# App kinds

Reader: **Author**. Every Loam app declares one of three manifest kinds (`plugin.kind`: `native`, `view`, or `mounted`), with `view` further choosing between `runtime = "worker"` and `runtime = "frame"`. This guide explains the contract, trust boundary, and build layout for each shape.

For exact manifest keys, grant names, and element allow-lists, see the generated [Manifest reference](reference/manifest.md), [Grants reference](reference/grants.md), and [Kit elements reference](reference/kit.md).

## 1. Worker view (`runtime = "worker"`)

Use a v5 worker view whenever the app author is not the deployer, when you want the app to work inside Loam's builder as well as a Git repository, or when you want the strongest runtime sandbox with zero DOM or network access.

- **Manifest:** `manifest_version = 5`, `plugin.kind = "view"`, `[view] runtime = "worker"`, `handlers = "dist/handlers.js"`, and optional `[[ui.resources]]` (`path = "dist/view.js"`) wired to `[ui.surfaces.main]`.
- **Handlers (`src/handlers.js`):** import `serveWorkerHandlers` from `@lushly-dev/loam-sdk/remote`. Handler keys omit the `<domain>-` prefix (for example, `'ping'` handles `<id>-ping`). Handlers run inside a dedicated Web Worker started by `sandbox/renderer/handlers.html` on the deployment's second-origin `sandbox_origin` under `sandbox="allow-scripts"` with `connect-src 'none'`.
- **View (`src/view.js`):** import `connectWorkerView`, `h`, and `client` from `@lushly-dev/loam-sdk/remote`. The view runs in its own worker and sends virtual-DOM patches to the renderer frame, which admits only elements in `WORKER_KIT_ELEMENT_NAMES_V1` and `RENDERER_ALLOW_LIST` ([Kit elements reference](reference/kit.md)).
- **Grants and keys:** repository-deployed worker apps may use any served grant in `SERVED_GRANTS_V2`; builder-stored artifacts (`source: 'artifact'`) are restricted to `ARTIFACT_GRANTS` (`store`, `clock`, `random`, `projects`, `documents`, `settings`, `events`; see [Grants reference](reference/grants.md)) and `ARTIFACT_MANIFEST_KEYS`, and can never declare `[[skills]]` (D199). Of `[app]` they may declare `scope_levels` alone, always with `workspace` in it (D266).
- **Build:** `vite build` produces classic IIFE bundles `dist/handlers.js` and `dist/view.js` via Vite's multi-environment config.

## 2. Frame view (`runtime = "frame"`)

Use a frame view (`kind = "view"` with default `runtime = "frame"`) when the deployer authors an app that needs full HTML/CSS inside a sandboxed second-origin iframe rather than the worker renderer's kit tree.

- **Manifest:** `manifest_version = 5`, `plugin.kind = "view"`, `[view] handlers = "dist/handlers.html"`, and optional `[[ui.resources]]` (`path = "dist/main.html"`).
- **SDK entry:** import `serveHandlers` and `connectView` from `@lushly-dev/loam-sdk/view`.
- **Single-file HTML build:** each page must be a single self-contained HTML file bundled with `singleFileHtml()` from `@lushly-dev/loam-cli/vite`. Its `package.json` build script runs two Vite modes: `vite build --mode main && vite build --mode handlers`.
- **Isolation and WebRTC (D185, D189):** both frames run on the deployment's second-origin `sandbox_origin` (different registrable site in production; D62) and communicate with the shell over `MessagePort`. However, browsers do not yet enforce CSP `webrtc 'block'`, so frame views retain WebRTC access (`RTCPeerConnection`) and can expose data the app itself holds (D185). Keep `runtime = "frame"` strictly for deployer-authored first-party apps; whenever an app is written by an outside author, use `runtime = "worker"` (D189), where code runs inside a dedicated worker with no WebRTC or network globals.
- **No changeable state at module level (#6110):** a shipped frame view reuses one handler frame across every project and the workspace while the kernel scopes `context.store` and documents per project. Keep state in `context.store`, documents, or per-frame instances instead of module variables; `scripts/check-loam-app-state.mjs` (`pnpm check:boundaries`) checks each shipped app's own `src/` tree and refuses changeable module-level state outside documented per-project-safe exceptions in `scripts/policy/loam-app-state.json` (builder worker apps get a separate worker per project instead, D266; bundled dependencies and undetected dynamic patterns remain the author's responsibility).

## 3. Native app (`kind = "native"`)

Use a native app for first-party or deployer-trusted apps that need direct access to Violet web components, custom editors, or high-density surfaces inside the shell page.

- **Manifest:** `manifest_version = 5`, `plugin.kind = "native"`, `[native] entry = "dist/native.js"`.
- **SDK entry:** export `defineApp({ sdk: 1, handlers, activate?, deactivate? })` from `@lushly-dev/loam-sdk`.
- **Scoped custom element registry (D174):** never touch the DOM or call `customElements.define` at module top level — `@lushly-dev/loam-testing` fails closed with `APP_GLOBAL_ELEMENT` when an import defines a global element. Instead, register your custom elements inside `activate(context)` using `context.registry.define(tag, ElementClass)`. Loam's browser support floor for native scoped registries is **Chromium 146**, **Firefox 159**, and **Safari 26** (desktop WebKitGTK ships a polyfill).
- **Trust disclosure (D54):** because native code executes in the shell origin, native apps are installed only by the deployer or through desktop `host-setup` consent, which discloses the app's kind, identity, and grants before install.
- **No changeable state at module level (#6110):** a shipped native app shares one ES module across every project and the workspace while the kernel scopes `context.store` and documents per project. Keep state in `context.store`, documents, or per-surface element instances (recreated on scope change); `scripts/check-loam-app-state.mjs` (`pnpm check:boundaries`) checks each shipped app's own `src/` tree and refuses changeable module-level state outside documented per-project-safe exceptions in `scripts/policy/loam-app-state.json` (bundled dependencies and undetected dynamic patterns remain the author's responsibility).
- **Giving the person a file (D275):** call `context.files.save({ name, read })` as their click is handled, before anything is awaited; Loam then calls `read` for the bytes, at most 64 MiB. On the desktop the system asks where the file goes, and Loam marks it as downloaded on Windows and macOS; in a browser it is a download. It is absent before SDK 0.4.0, so check for `context.files`.
- **Styling:** use Violet design tokens only (`loam-design`, verified by `lint:tokens`).

## 4. Mounted server (`kind = "mounted"`)

Use a mounted app to bring an existing or standalone MCP server into Loam without rewriting its logic in TypeScript.

- **Manifest:** `manifest_version = 5`, `plugin.kind = "mounted"`, `[mount] prefix = "<id>"`, `transport = "http"` (or `stdio` on desktop only; static hosts refuse `stdio` with `MOUNT_TRANSPORT_UNAVAILABLE`).
- **Command exposure (D65):** every mounted command's exposure is explicit (`expose = { agent, palette, apps, mcp, cli }`), configured either in the deployment (`loam.deployment.toml`) or a plugin's `[engine.mount.commands."<name>"]`. Naming a command table replaces the instance default for that command.
- **Untrusted content labels (D144):** mounted servers are treated as untrusted content sources. Configure `labels = "per-part"` or `labels = "whole"` so Loam attaches `dev.loam/labels` markers and propagates taint across tool calls and copilot context.
- **Trusted apps (D251):** set `trusted = true` on the app's entry in `loam.deployment.toml` (`deployment_version = 5`) once you have reviewed it, or let an owner turn it on under Settings, Autonomy, Trusted apps. Agents can then use every command the app's manifest lists: reading, making and editing run, and deleting or sending something out asks the person first. An app can't mark itself trusted. **Label each tool honestly** in `[[mount.tools]]`, because the labels decide what asks:

  ```toml
  [[mount.tools]]
  tool = "picture-make"
  effects = ["external", "store-write"]
  sends = false            # calls an outside model, but sends nothing to anyone

  [[mount.tools]]
  tool = "picture-share"
  effects = ["external"]   # with no `sends = false`, taken to send something out, so it asks
  ```

  Give each tool the exact name its server uses, or it stays closed. A tool that deletes must report `destructive: true` from the server, or have `destructive = true` on its entry under `commands`. A tool that changes something and gives no `effects` asks every time. A plain MCP server's own hint counts here: `destructiveHint: true` asks, and with no hint a tool that changes something asks until its entry says `destructive = false`.

  An owner's yes is for one server. Loam can't see a changed address behind the same instance, so give a different server a new instance id.
- **A command for people only (D276):** say that no agent may run a command, such as one that approves something, with `people_only` on its tool (manifest version 5 or later):

  ```toml
  [[mount.tools]]
  tool = "picture-approve"
  effects = ["store-write"]
  people_only = true
  ```

  No agent can run the command, and neither can another app. A trusted app, an owner's yes and `expose = { agent = true }` don't change that. Loam offers it to no agent, and its search and its lists of commands leave it out for them. An agent that calls it by name is told to ask the person. A specialist or a document type that names the tool fails `loam app check`, and Settings offers no rule about agents for it.

  Give the tool's name as your server lists it. A misspelled entry keeps nothing from agents. With `mount.only`, `loam app check` refuses an entry that `only` leaves out. Without it, Loam finds out when it connects: the console shows a warning on the app's panel, with the app's other warnings, and `app-instance-list` has it too. Look there after you connect the app.

  Your page calls the command as it calls any other tool, and the deployment opens it to people in the usual way, with `expose = { palette = true }`. The shell's search then offers it too. Loam can't see a press inside your page, so it asks the person in its own dialog each time your page calls the command. An old yes never answers a later call. After a no, the same call is turned down for a minute without asking. The command can't take a file from the page: send the file with another command first, then name it here. The journal keeps the call with your app's page and the question the person answered.

  If the person is looking at something else, the question waits in their inbox. Your page's call ends at once with `CONFIRMATION_PENDING`, and `error.details.notification` holds the question's id. The command runs when they say yes, without your page. To learn what became of it, call the same tool again with that id. Such a call asks nothing and runs nothing:

  ```js
  // `app` is the MCP Apps client your page already calls tools with
  const learned = await app.callServerTool({
    name: "picture-approve",
    arguments: { picture: "pic_1" },
    _meta: { "dev.loam/asked": id },
  });
  // learned.structuredContent.data: { state, result?, reason?, expiresAt }
  ```

  `state` is `pending`, `confirmed`, `declined`, `expired` or `withdrawn`. When it is `confirmed`, `result` says whether the command worked and what it answered. A call without the id is a new question. A question expires after 10 minutes.

  To approve many things at once, make it one command that names them all, so the person is asked once. Loam puts at most five questions from one app in the inbox within 10 minutes, answered or not, and refuses the next with `RATE_LIMITED`. While its dialog is open, another call that needs one gets `OVERLAY_MODAL_BUSY`.

  What this does not cover:
  - Your server. Anyone who can reach it without Loam can call the tool, so it still checks who is calling.
  - Its name. An agent may still read it in the deployment's settings, in a question that waits in the inbox or in how often the app is used.
  - What your page and your server say. The dialog shows the title your server gives the command, so give it a clear one, and under it the command's own name. It shows what your page sends as well, so send a name the person knows beside an id: `d_81f3` alone doesn't say what they approve.
  - An agent that controls the person's own screen, which can press what the person can.
  - On a hosted Loam, the server takes the page's word for whether an agent is asking. The dialog is the page's.

  A Loam from before this key refuses the whole manifest, with `MANIFEST_UNKNOWN_KEY`, so the app does not load there and nothing opens.
- **Specialists (D253):** while the app is trusted, Loam's own agent can hand a whole task in it to a specialist. Without any work from you that is one with every command the app opens to agents, up to 124. Declare your own to narrow what each may use and to say how the work is done, with the server's tool names as `mount.only` or `[[mount.tools]]` lists them:

  ```toml
  [[agents]]
  id = "retoucher"
  title = "Retoucher"
  description = "Edits one picture until it matches a request"
  instructions = "Read the picture first. Crop before you change color. Read it back at the end."
  tools = ["picture-list", "picture-crop"]
  ```

- **Showing where an agent works (D255):** while an agent uses the app, its open page can point at the thing the agent is on. Name the input that holds that thing's id with `acts_on`:

  ```toml
  [[mount.tools]]
  tool = "picture-crop"
  effects = ["store-write"]
  acts_on = "picture"      # crop's input { picture: "pic_12", ... }
  ```

  The page then gets `dev.loam/activity` in its host context, for each call of the app's commands: `{ call, state, command, agent, item }`, where `state` goes from `started` to `done` or `failed`, with `working` for a task and `stopped` for one that was ended. A call that turns out to need the person is `stopped` too, and starts again when they agree. Draw the pointer at `item` and take it away on `done`, `failed` or `stopped`. It never says what the call was given or answered; read the thing again for that. A native app names the same input in `app.resource_keys`, and its surface gets `activityChanged(activity)`.
- **Documents (D263, D271, D270):** let what your app makes show in the project it was made in, beside everything else there. Declare a document type and name the command that lists what your app holds in a project:

  ```toml
  [[ui.documents]]
  id = "clips"
  title = "Clip"

  [ui.documents.list]
  command = "clip-list"    # your server's own name for it
  items = "clips"          # the key of its answer that holds the array
  ```

  The command only reads, needs no input, and works out the project from `dev.loam/scope`. It answers with one entry for each document:

  ```json
  { "clips": [{ "id": "My Film/opening", "title": "Opening", "updatedAt": "2026-12-25T10:00:00Z" }] }
  ```

  - **`id`** is any text up to 256 characters. Keep it the same for good, through a rename too: a new id is a new document.
  - **`updatedAt`** is optional. Name other fields with `id`, `title` and `updated` in `[ui.documents.list]`.
  - With nothing in the project, answer with an empty array.
  - If you could not look everywhere, add `"incomplete": true` beside the array, and Loam marks nothing as gone. It is `true`, `false` or left out: `null` is a wrong answer.
  - You may add `"project"` beside the array: the id you got in `dev.loam/scope`. Loam then refuses an answer about another project, so a mix-up in your app changes nothing here.
  - Spell the command as your server does. Loam finds `Clip_List` from `clip-list` too, but your owner's trust covers a tool only by its exact name, so an outside agent would then need a person's yes each time. If your server has both, Loam runs the one you name.
  - An agent can ask for the list only where it may run the command itself. `expose = { palette = true, agent = false }` on the command keeps agents out, and your people's pages still list the documents.
  - Loam runs the command by itself, so it must be a plain read. Loam refuses one that changes or deletes something, sends something out or needs a person's approval. An entry in `[[mount.tools]]` that says so counts, however it spells the tool.
  - A list that is wrong anywhere, over 1,000 long or over 256 KiB changes nothing, and so does one that takes over 15 seconds, or that your app gave before it dropped or connected again. Where one answer lists two types, a mistake in either changes neither. `app-get` in that project says why in `notices`; `document-sync` asks again.
  - Loam asks when your app connects, when a person opens the project or comes back to Loam's window, and after your app's own commands changed something there. While the window stays in front Loam does not ask by itself, so work done elsewhere shows at the next of these.
  - Loam reads the id, the title and the time, and keeps nothing else you send, in its journal either.
  - Your app keeps its icon in the rail while it only lists documents. Once New has a line for one of its types (below), New is the way to it and it has none.

  Name the command that shows one document, and it opens in a tab with your app's page for it, beside notes and everything else:

  ```toml
  [ui.documents.open]
  command = "clip-get"
  id = "clip"              # the input that takes the id; "id" when left out
  summary = "about"        # optional: the key of its answer with plain text about the document
  ```

  - **The page** is the one your server names on that tool, in `_meta.ui.resourceUri`, as MCP Apps has it. It needs `views = true` in the deployment and a sandbox origin, as any `ui://` view does.
  - **It gets** `ui/notifications/tool-input` with `{ "clip": "My Film/opening" }`, then `ui/notifications/tool-result` with your command's answer. Show the document the input names.
  - **The command** must be a plain read, as the list's. Loam runs it when a person first looks at the tab and when they try again, and waits 15 seconds.
  - **What your page calls** runs in the document's project, by the same rules as on your app's own page.
  - **Save as the person works.** Your page is kept while its tab is open, hidden or not, but it goes when the person opens another project or reloads, and it starts again when they come back. In a browser without `moveBefore` it also starts again when its tab moves to another group. It goes too when your app is turned off or no longer lists the document. Loam does not ask your page whether something is unsaved.
  - **When its tab closes or the person opens another project,** your page gets `ui/resource-teardown`. It has 500 ms to save what is left, and is gone once it answers. Do not count on it: a reload and an app that is turned off give no time.
  - **With no `open`, no page, or pages turned off,** the tab shows the title, the type, when it changed, the summary and `Open <your app>`. The summary is plain text and is cut at 500 characters. Your command's answer is not journaled.

  Your app keeps the documents: Loam holds the name, the id and the time. Name the commands that make, rename, remove and restore one, and people and agents do it from the project (D271):

  ```toml
  [[ui.documents.kinds]]     # if you make more than one kind, or will
  id = "short"
  title = "Short clip"
  icon = "system/clock"      # the type's when left out

  [[ui.documents.kinds]]
  id = "reel"
  title = "Reel"

  [ui.documents.create]
  command = "clip-new"
  title = "title"            # the input that takes the title; "title" when left out
  id = "id"                  # the key of its answer with the new id; "id" when left out
  kind = "kind"              # the input that takes the kind's id; needed with kinds
  request = "request"        # the input that takes a key

  [ui.documents.rename]
  command = "clip-rename"    # takes "id" and "title"

  [ui.documents.remove]
  command = "clip-remove"    # takes "id"

  [ui.documents.restore]
  command = "clip-restore"   # takes "id"
  ```

  - **Name only what you do.** What you leave out is not offered, and Loam says to do it in your app.
  - **Each command** changes something in your own store. Loam refuses one that sends something out or needs an approval at your server, and only `remove` may delete. Loam runs it in the document's project, which you get in `dev.loam/scope`.
  - **Make an empty document at once.** Nobody is asked for a name: it is called by its kind, or by the type. Answer with its id, `{ "id": "My Film/short-1" }`, and list it from then on.
  - **Kinds are a second list in New**, under your type's name, also when there is only one so far: a type `Print` with the kind `Poster` is `Print`, then `Poster`. One kind with the type's own name is a single line, as with no kinds.
  - **Give `kind` in your list** too, with `kind = "kind"` in `[ui.documents.list]`, so its row shows the kind's name and icon.
  - **Take `request` if you can.** It is a key. When your answer is lost, Loam sends the same key again, and you answer with the document you already made. Without it Loam reads your list first, which finds most of them and not all.
  - **`restore` decides the word.** With it the menu says `Move to trash`, and nobody is asked. Without it the menu says `Delete`, and a person is asked first, for an agent too.
  - **An agent asks a person** wherever its own call of your command would, so what you say of each command holds here too. Mark `remove` as destructive and an agent asks before it, also with a `restore`.
  - **When you refuse**, say why in `error.message` in a person's words. Loam shows it as text after its own: `Short clip could not be created.` and then your message.
  - **Your app has no icon in the rail** while New has a line for one of its types. It gets one back if Loam finds that it runs none of the `create` commands you name, and a second instance of your app has one, since the first has the types. A person gets to your own page with `Open <your app>`, in a document's tab and in search. To keep an icon, declare `[ui.surfaces.rail]` with a `label` and an `icon`.
  - **Answer within a minute.** A later answer counts as lost, and Loam tells the person that it does not know what came of it.

  [Every key](../phases/2-documents/spec.md#23-documents-a-connected-app-keeps) is in the specification.
- **Held confirmations and previews (L7, N6, D237–D238):** set `approvals = "shell"` and configure `preview = { command = "<read-cmd>", input = [...], optional = [...] }` on sensitive actions. When an agent or app calls a held command, Loam pauses with `CONFIRMATION_PENDING`, fetches the read-only preview, and waits for the person's explicit approval. Use `optional` for input keys that may be omitted on both the held action and its preview (N6), and call `confirmation-list` on reload to recover pending confirmations (D237–D238).
- **Long-running operations (L3):** set `tasks = true` on the mount (and `task_state = "<status-cmd>"` on individual commands) to expose MCP Tasks through Loam's `task-start`, `task-get`, `task-list`, and `task-cancel` commands and titlebar task indicator (`loam-task-panel`).
- **Who is calling:** name `account`, `calling-app` or both in `caller_identity` to be told a private ID for the signed-in account and which app is asking (a hosted deployment tells the account alone; [the guide](plugins-and-desktop.md#telling-the-engine-who-is-calling-caller_identity)).
- **Mounted `ui://` views (D169, D239):** mounted servers can contribute sandboxed `ui://` resources that read instance images, invoke exposed instance tools, and receive instance updates without leaving the sandbox origin. A page hands its app a picture in an argument the tool marks `x-mcp-file`. To take any other file, such as a recording, name `application/octet-stream` in that mark's `accept`, and have the page send it in parts of at most 8 MiB with `mimeType: 'application/octet-stream'`. As base64 a part must also fit in one message to your server, which takes 1 MiB unless you raise it: parts of 700 KB fit everywhere, and full ones need `maxBodyBytes: 12 * 1024 * 1024` on your server. A hosted Loam has limits of its own and never takes a full part. Loam keeps what your command answers and none of the bytes it was sent, so answer with an id ([the rules](../phases/5-copilot/spec.md#amended-2026-12-10-a-mounted-view-calls-its-own-instances-tools-and-hands-it-a-picture-4860-d239)).
- **Saving a file for the person (#6471):** a page's frame can't download. Hand the file to Loam for a browser download or the desktop's system save window. Show the button only where Loam offers it.

  ```js
  // `hostCapabilities` is in the answer to `ui/initialize`.
  saveButton.hidden = !hostCapabilities.downloadFile;

  saveButton.onclick = async () => {
    const answer = await request('ui/download-file', {
      contents: [{
        type: 'resource',
        resource: { uri: 'file:///icon.svg', mimeType: 'image/svg+xml', text: svg },
      }],
    });
    if (answer.error) show([answer.error.message, answer.error.data?.suggestion].filter(Boolean).join('. '));
  };
  ```

  For a picture or a sound, send `blob` with base64 in place of `text`, padded with `=` and with no line breaks. Send one file per request, up to 100 MB in a browser or 64 MiB on the desktop. Both limit SVG, XML and other files checked for code to 10 MB.

  In a browser `{}` means Loam handed the file to the browser. On the desktop the person chooses where to save it, and `{}` means the file was written. Cancellation or failure returns `-32000`. Your page and engine never receive the destination.

  While the app is trusted, the person's press starts the download or opens the system window directly, so send it within 5 seconds of the press. One press is good for one request, also one that Loam refuses, and a second press within 5 seconds of that request counts as the same one: Loam then asks. A key counts as a press too, so a trusted page can save a file while the person types in it. In Firefox and Safari a trusted page can also take the focus while the person types in Loam, and the next key then counts as its press. In every other case Loam asks the person first. After a no, it asks again only once they press something in the page. Loam hears of a press with the request alone, so after a no it refuses a file that took over 5 seconds to make: keep the file, and send it at the next press. A page behind another tab can't save or ask.

  | Refused | What to do |
  | --- | --- |
  | A link, a program, a script, an installer, HTML | Send the file itself, in another format or in a zip file |
  | `.doc`, `.dot`, `.xls` and `.ppt`, which may hold macros | Save `.docx`, `.xlsx` or `.pptx`, and a graph as `.gv` |
  | An SVG with `foreignObject`, as a drawing program writes for a background blur | Turn the effect into a picture, or leave it out |
  | An SVG with `ENTITY`, as Illustrator writes to edit the file again | Export it without Illustrator's editing data |
  | An SVG or XML file with a script, an attribute whose name starts with `on`, a link that is code, or an SVG picture inside it | Leave that out. A picture inside may be PNG, JPEG, GIF, WebP, AVIF or BMP |
  | XML that is not well formed or not UTF-8, or has a name such as `&nbsp;` in an attribute | Write it with an XML library, as UTF-8, with `&#160;` in place of the name |
  | A file that begins with `<!--` or a tag of HTML, as `<script>` or `<p>`, whatever its ending | Begin an XML file with `<?xml version="1.0"?>`, or put the file in a zip file |

  The last row holds for every ending but `.svg`, `.mml`, `.xml` and `.rdf`, which open as XML, and `.txt`, `.csv`, `.css`, `.ics`, `.vcf`, `.vtt` and `.rtf`, which open as text. Nor is Markdown (`.md`, `.markdown`) looked through, since it may rightly begin with a tag, though Firefox runs a script in one that does. A link in an SVG may go to a web address, and a picture in it may come from one: the site is then asked for it each time the file is opened.

  Words in a comment or in the text, such as `<script>` in a comment, are no reason to refuse a file. See [the rules](../phases/5-copilot/spec.md#amended-2026-12-29-a-mounted-view-saves-a-file-for-the-person-6471).
- **Using the person's own AI key (D279):** a person can add a key for Anthropic, Google Gemini or OpenAI in Loam, under Settings, then Keys. Your server uses it through Loam and never sees it. Say in the manifest (version 5 or later) which services you work with, any one of which is enough, and what for:

  ```toml
  [mount.keys]
  services = ["anthropic"]   # any of "anthropic", "gemini" and "openai"; one with a key is enough
  use = "draft text"         # the person reads: Asks for a key to draft text.
  ```

  Loam then starts your server with `LOAM_KEYS_URL` and `LOAM_KEYS_TOKEN` in its environment. They are for that server alone, and new at each start. Ask which service to use, and send that service's own request to it through Loam:

  ```js
  const { LOAM_KEYS_URL: url, LOAM_KEYS_TOKEN: token } = process.env;
  const authorization = `Bearer ${token}`;

  const now = await (await fetch(url, { headers: { authorization } })).json();
  // { version: 1, service: 'anthropic' }, or `service: null` with the reason in `error`.
  if (!now.service) throw new Error(`${now.error.message} ${now.error.suggestion}`);

  const answer = await fetch(`${url}/anthropic/v1/messages`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 1024, messages }),
  });
  ```

  | Service | Requests Loam passes on, all `POST` | Your own headers it passes on |
  | --- | --- | --- |
  | `anthropic` | `/anthropic/v1/messages` | `anthropic-version`, `anthropic-workspace-id` |
  | `gemini` | `/gemini/v1beta/interactions`, `/gemini/v1beta/models/<model>:generateContent`, `/gemini/v1beta/models/<model>:streamGenerateContent`, also with `?alt=sse` | `api-revision` |
  | `openai` | `/openai/v1/responses` | None |

  - **Ask again before each piece of work.** The person can choose another service, or none, at any time. The next request then gets an error, and nothing restarts.
  - **An error with the header `x-loam-keys: error` is Loam's own**, with `code`, `message` and `suggestion` in `error`, ready to show. After `SERVICE_FAILED` the service may have done the work and charged for it, so don't send the request again by yourself.
  - **Every request is charged to the person.** Send `store: false` where the service has it, and no `background: true`: through Loam nothing can fetch, stop or delete such work later.
  - **A button that opens Keys:** your page sends `dev.loam/open-keys`, with no parameters, when the person presses it. Without a press Loam refuses. Show the button when your server says that there is no key.
  - **Not everywhere.** Without `LOAM_KEYS_URL`, this Loam keeps no keys or did not start your server, so ask for a key in your own way. The desktop app and a hosted Loam don't keep any yet, and a Loam from before this key refuses the whole manifest.

  [The rules](../phases/5-copilot/app-keys.amendment.md) say what Loam checks and what it can't.
- **Emitted skills (D241):** Loam never proxies or re-emits `skills/*` from a remote mounted MCP server. To emit agent guidance for a mounted app, include `[[skills]]` files inside the deployer's local packed mount directory (checked by `loam app check` and `loam deployment check`).

## Scaffold and check each kind

`loam app new` scaffolds every shape with manifest version 5 and refuses invalid flag combinations (`CLI_USAGE`) before writing any file:

<!-- guide-run -->
<!-- guide-expect: "success": true -->
<!-- guide-expect: Packed 1 files. -->
```sh
loam app new tracker --kind view --runtime worker --dep-spec "link:${LOAM_PACKAGES}/{unit}"
loam app new bridge --kind mounted
loam app check bridge
loam app pack bridge --out bridge/dist/package
```

Notice that a `mounted` scaffold has no JavaScript bundle to compile, so `loam app check` and `loam app pack` succeed immediately. For `native`, `view --runtime frame`, and `view --runtime worker`, install or link dependencies and run the package's `build` script before `loam app check`.
