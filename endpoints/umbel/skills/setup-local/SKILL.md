---
name: setup-local
description: >
  Sets up a local Umbel instance for one person: a workspace with memory and context, the MCP
  server in the harness and, if they want it, session capture through umbel-hook. Use when
  someone asks to set up, install or connect Umbel on their own machine; not for a hosted install.
---

# Set up a local Umbel instance

You take a person from the two binaries to a workspace their harness uses. Every step is a command;
this skill says what to ask, what to show and where to stop. Claude Code is the only harness with
hook settings to print. For another, connect the server with that harness's own command and stop at
step 6: capture there goes through the hook's `generic` profile, which the person wires themselves
(the README's "A harness with no profile of its own").

Three rules hold throughout, because each step touches something that is the person's:

- Read only the paths the person names. Never search a home directory.
- Show what a step will write before it writes, and write only on an explicit yes in the chat. A
  harness's permission prompt is not that yes: permissive modes skip it.
- Never delete a workspace or overwrite an `umbel.toml`. `init` refuses to.

The commands below use `~/umbel-ws` for the workspace and `~/.claude/settings.json` for the
settings file; use the paths the person gives. `first-party/tests/it/setup_skill.rs` walks every
command here, so change the test with the skill.

## 1. Detect

```sh
command -v umbel-first-party
command -v umbel-hook
umbel-first-party --version
```

If either binary is missing, install both with the `cargo install` lines in the README's
[Capture sessions with umbel-hook](../../README.md#capture-sessions-with-umbel-hook), run from a
checkout of this repository.

## 2. Ask

Ask, in one message:

1. The workspace directory. Make it an absolute path before using it: the server and the hooks run
   from directories of the harness's choosing. If it already holds an `umbel.toml`, keep that
   workspace and go to step 4.
2. Whether to capture sessions (step 6). It is opt-in; say what is captured, from the README's
   "What is captured, and what never is", before they answer.
3. The plugins. This skill sets up `memory` and `context`, which capture needs.

## 3. Write the workspace

Show the configuration, then write it once the person agrees:

```sh
umbel-first-party init ~/umbel-ws --plugins memory,context --dry-run
umbel-first-party init ~/umbel-ws --plugins memory,context
```

The dry run prints the `umbel.toml`, its grants included, and writes nothing. `memory_write` is
allowed for the space `main` because the workspace is one person's on one machine.

## 4. Check

```sh
umbel-first-party --workspace ~/umbel-ws workspace doctor
umbel-first-party --workspace ~/umbel-ws plugin list
```

The doctor must exit 0 with `"healthy": true`. Otherwise stop, and give the person the failed
check's message and suggestion. The plugin list must show `memory` and `context` loaded. A
workspace kept from before may lack them: `init` never edits one, so stop and point the person at
the README's paragraph on adding the two tables by hand.

## 5. Connect the server

Through the harness's own command, so its own consent applies. `--workspace` goes before the verb:

```sh
claude mcp add --scope user umbel -- umbel-first-party --workspace ~/umbel-ws serve --stdio
```

## 6. Wire the hooks (only if they chose capture)

Ask which settings file: `~/.claude/settings.json` for every project, or one project's
`.claude/settings.local.json`, which is the person's alone. Not the project's `.claude/settings.json`:
that one is shared, usually committed, and the hooks name the person's workspace path. If the file
is a symbolic link, use the path it points to throughout, so the rename below keeps the link.

If the file does not exist yet (check first; its directory may be missing too), there is nothing
to merge or back up: create the directory, write `print-settings` without `--merge` to the new file
named below, show it whole, and on a yes rename it into place.

Otherwise write the merged file beside it, starting from a copy so it keeps the file's permissions,
and show the difference. Run the lines one at a time:

```sh
cp -p ~/.claude/settings.json ~/.claude/settings.json.umbel-new
umbel-hook print-settings claude-code --workspace ~/umbel-ws --merge ~/.claude/settings.json > ~/.claude/settings.json.umbel-new
diff -u ~/.claude/settings.json ~/.claude/settings.json.umbel-new
```

`print-settings` only prints: it keeps every key and hook the file has and adds an entry only where
no hook runs the same command, so a second run changes nothing. If it exits 1 (the file is not a
JSON object of hooks, or cannot be read), stop before the `diff`: remove the `.umbel-new` file and
give the person its suggestion. The `diff` itself exits 1 whenever the files differ, which is
expected.

Ask for an explicit yes. On a yes, keep a timestamped backup, then rename the new file over the old:

```sh
cp -p ~/.claude/settings.json ~/.claude/settings.json.umbel-backup-$(date -u +%Y%m%dT%H%M%SZ)
mv ~/.claude/settings.json.umbel-new ~/.claude/settings.json
```

On a no, remove the `.umbel-new` file, print the fragment for the person to add by hand and point
them at the README's [Capture sessions with umbel-hook](../../README.md#capture-sessions-with-umbel-hook):

```sh
umbel-hook print-settings claude-code --workspace ~/umbel-ws
```

The workspace is in each hook's command, so no shell profile changes.

## 7. Confirm

Now: the doctor was healthy in step 4. The harness loads the server in its next session, where
`workspace-show` answers over MCP.

Capture can't be proved in the session doing the setup (a window closes after 20 turns, the rest at
the session's end). If the hooks are in place, written in step 6 or merged by hand, leave the person
this check for their next sessions:

1. Remember one fact of theirs at a terminal; the memory plugin asks them to confirm it as their own:

   ```sh
   umbel-first-party --workspace ~/umbel-ws call memory-remember '{"class": "semantic", "subject": "Seed trays", "text": "Seed trays are watered from below."}'
   ```

2. The next session starts with it in its context.
3. After that session ends, `status` shows no `lastError`, and a recall finds words from it:

   ```sh
   umbel-hook status
   umbel-first-party --workspace ~/umbel-ws call memory-recall '{"query": "<words from the session>", "authorities": ["transcript"]}'
   ```

## 8. Undo

Tell the person how to reverse each step:

- The server: `claude mcp remove --scope user umbel`.
- The hooks: move the `.umbel-backup-*` file back over the settings file, or remove the four entries
  as the README's "Turning capture off" says.
- What was captured: forget it by session or by project. The forget asks first.

  ```sh
  umbel-first-party --workspace ~/umbel-ws call memory-forget '{"session": "<session id>"}'
  ```

- The workspace directory is the person's to delete; this skill never deletes it.
