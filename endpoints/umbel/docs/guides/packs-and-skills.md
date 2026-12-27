Reader: Author.

# Packs and skills

Plugins can ship two kinds of static content alongside (or instead of) executable commands: **packs** (structured data, templates, and prompts read by the plugin itself) and **skills** (agent instruction packages served over MCP and exported via the CLI). A `kind = "pack"` plugin ships packs and/or skills with no executable code.

## Packs

A pack is a directory declared in `[[packs]]` with a `pack.toml` (`pack_version = 1`) and up to three subdirectories: `data/`, `reference/` and `rules/`.

- **Isolation:** A pack is readable **only by the plugin that owns it** (through its `packs` grant, `cx.pack_read(pack_id, path)`). Other plugins cannot read another plugin's packs.
- **Per-space overrides:** Deployers can replace a plugin's whole pack for a specific space by placing a pack directory at `<workspace>/spaces/<space>/packs/<plugin_id>/<pack_id>/`. The host validates overrides on read with the same `PACK_INVALID` rules (`pack_version`, at most 1 000 files, 1 000 folders and 64 MiB, folders at most 32 deep, no symlinks escaping the pack root or looping back).
- **Checking packs:** `plugin check` and `workspace doctor` check every declared pack as loading does (`pack.toml`, paths, and byte/file caps). A symlink in a plugin's own pack may lead anywhere inside the plugin; one that leaves the plugin is refused with `PACK_INVALID` (with `PLUGIN_MANIFEST_INVALID` when the declared pack folder is itself that link).

## Skills

A skill is a directory declared in `[[skills]]` containing `SKILL.md` (with YAML frontmatter `name` and `description`) plus optional supporting files.

- **Naming rules:** Skill names are kebab-case (`^[a-z][a-z0-9-]{0,63}$`) and must begin with `<plugin.id>-` (or equal `<plugin.id>`).
- **Reserved host skill names:** The host reserves `setup-umbel` and `build-umbel-plugins` (D254). Any plugin declaring either name is refused with `SKILL_NAME_RESERVED` at load, in `plugin check`, and in `workspace doctor`, even when `[skills] host = false`.
- **Checking skills:** `plugin check` and `workspace doctor` check every declared skill as loading does (`SKILL.md`, frontmatter, paths, and the 512-file / 512-folder / 16 MiB / 32-depth caps). A symlink in a skill folder may lead to another place in the plugin outside the skill folder (counted toward the caps, not listed); a link to a file the skill already lists, a loop, or a `SKILL.md` that links elsewhere inside the plugin is refused with `SKILL_INVALID`. A link that leaves the plugin is refused with `SKILL_INVALID` (or `PLUGIN_MANIFEST_INVALID` when the declared skill folder or its `SKILL.md` is itself that link).

## Three delivery paths

Every loaded skill — both built-in host skills (`origin: "host"`) and plugin skills (`origin: "plugin"`) — is served through all three paths:

1. **MCP Skills extension:** `skills/list` and `skills/get`.
2. **MCP Resources:** `resources/list` and `resources/read` (`umbel://skills/<name>/SKILL.md`).
3. **CLI:** `skill list` (returning `name`, `origin`, `version`, and for plugin skills `instance` and `plugin`) and `skill export dir=<path>` (writing `<dir>/<name>/` plus `.umbel-origin.json`, refusing to overwrite modified files unless `force=true`).

## Host skills and the off switch

Every Umbel binary ships two built-in host skills visible in every space and every `auth.mode`:

- `setup-umbel` — guides an agent through setting up a local Umbel instance and harness hooks.
- `build-umbel-plugins` — guides an agent through scaffolding, testing, checking, and enabling Umbel plugins.

To hide host skills in a workspace, add `[skills]` to `umbel.toml`:

```toml
[skills]
host = false
```

## Scaffold, check, enable, and export a pack plugin

<!-- guide-walk: run -->
```sh
umbel-first-party plugin new kind=pack id=handbook dir=./handbook
umbel-first-party plugin check path=./handbook
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "healthy": true
  }
}
```

This creates a code-free `pack` plugin and verifies its manifest, `pack.toml`, and `SKILL.md`.

<!-- guide-walk: run -->
```sh
umbel-first-party init ./pack-ws
mkdir -p ./pack-ws/plugins
cp -R ./handbook ./pack-ws/plugins/handbook
cat <<'EOF' >> ./pack-ws/umbel.toml

[plugins]
enabled = ["handbook"]
EOF
umbel-first-party --workspace ./pack-ws plugin list
umbel-first-party --workspace ./pack-ws skill list
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "skills": [
      {
        "name": "handbook-guide",
        "origin": "plugin",
        "instance": "handbook"
      }
    ]
  }
}
```

`skill list` shows `handbook-guide` (`origin: "plugin"`, `instance: "handbook"`) alongside the built-in host skills.

<!-- guide-walk: run -->
```sh
umbel-first-party --workspace ./pack-ws skill export dir=./exported-skills skill=handbook-guide
```

<!-- guide-walk: expect -->
```json
{
  "success": true
}
```

`skill export` writes `./exported-skills/handbook-guide/SKILL.md` and `.umbel-origin.json`.
