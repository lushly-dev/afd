# @lushly-dev/violet-cli

Command-line interface for Violet Design, a hierarchical design token platform.

```bash
npm install --save-dev @lushly-dev/violet-cli@preview
npx --no -- violet --help
```

Published to npm as a preview: install the `preview` tag as above, since `latest` is a placeholder without the CLI. `--no` stops npx downloading `violet`, an unrelated npm package, and `--` passes flags such as `--from` and `--json` to Violet instead of npx.

Export a node tree kept as DTCG files in your repo, with no database (one node per file, each naming its parent under `$extensions["dev.lushly.violet"]`):

```bash
npx --no -- violet --from ./tokens export css vintage-dark --selector '[data-theme="vintage-dark"]' -o dist/vintage-dark.css
npx --no -- violet --from ./tokens export ts vintage-dark -o dist/vintage-dark.ts
npx --no -- violet --from ./tokens export lua vintage-dark --prefix vintageDark --theme-map fenui-map.json
```

A node file is DTCG JSON. The node ID defaults to the file name without `.tokens.json`:

```json
{
  "$extensions": { "dev.lushly.violet": { "parent": "vintage", "type": "theme" } },
  "color": { "$type": "color", "bg": { "$value": "#1A1612" }, "fg": { "$value": "{color.ink}" } }
}
```

Settings: `node`, `parent`, `type`, `includes`, and `tiers: true` to read top-level `global` / `semantic` / `component` groups as token tiers (left out of IDs and aliases). Every `*.json` under the directory is read, and aliases resolve in the context of the exported node.

To build on a shared base installed as a package, give `--from` more than one directory, by repeating it or as a comma-separated list. Every directory is read into one tree, so a node in one names a parent or include in another, and aliases resolve across them:

```bash
npx --no -- violet --from tokens --from node_modules/@acme/base/tokens export css brand
npx --no -- violet --from tokens,node_modules/@acme/base/tokens export css brand
```

A node ID defined in two directories fails with `NODE_ALREADY_EXISTS` and names both files. Files are named by the directory as you gave it, so relative to the working directory for a relative one. A file reached twice, through a repeated directory or one inside another, is read once. A value that names an existing path is read as one directory even if it holds a comma. A missing directory, or one without `*.json` files, fails with `VALIDATION_ERROR` naming it (the `CommandResult` under `--json` or `--agent`).

`violet cicd setup -n <node>` writes GitHub workflows that run these steps in CI: `tokens-validate.yml` on pull requests, `tokens-release.yml` on `tokens-v*` tags, and `tokens-sync.yml`, which fetches exports from a hosted Violet API instead, daily at 04:41 UTC as well as on a manual run or a `violet_tokens_updated` repository dispatch (`--templates sync,validate,release,snapshot,record`, `--tokens-dir`, `--output`, `--force`; `--json` lists the next steps). `--tokens-dir` takes the same comma-separated list as `--from`, such as `tokens,node_modules/@acme/base/tokens`; the validate workflow runs on changes to each directory, and on `package-lock.json` for one under `node_modules`. A workflow generated with a single directory keeps working unchanged.

`--theme-map` is a JSON object mapping FenUI semantic names to color token IDs, e.g. `{ "surfacePanel": "color.bg" }`.

Without `--from`, the CLI keeps nodes in a SQLite database (`~/.violet/violet.db`, or `--db <path>`), which needs the optional `better-sqlite3` package. `violet call <command>` runs any registered command by name, and `violet mcp start` starts the MCP server. `violet compare <a> <b> [c] [d]` puts two to four nodes side by side and prints the tokens that differ from the first, with how alike each pair is (`--all` for every token, `--category`, `--filter`). It runs `violet-token-compare`; the older two-node `violet-node-compare` is deprecated and will be removed in `@lushly-dev/violet-afd` 0.5.0.

## A hosted service

`--service <url>` sends a command to a hosted Violet service ([`endpoints/violet-service`](../violet-service/README.md)) instead of a database. The service runs it under its API key and scopes, and the CLI prints the service's result as it came, `suggestion` included. You need a key, not the database's credentials:

```bash
export VIOLET_API_KEY=...   # a key with the scopes the command needs
npx --no -- violet --service https://violet.example.com call violet-import-tree -i "$(cat tree.json)"
npx --no -- violet --service https://violet.example.com token override --node-id brand-dark --token-id color.accent --value '#34D399'
```

Every command generated from the registry, and `violet call`, go to the service (the key commands, which only the deployment's root key runs, through `call`: `violet --service <url> call violet-key-create -i '{...}'`); the offline `apikeys` commands stay on your machine, and a command that needs a local database (`init`, `demo seed`, `cicd export`) is refused with `UNSUPPORTED_OPTION`. The key comes from `VIOLET_API_KEY` or from a file with `--api-key-file <path>` (`-` reads stdin). No flag takes the key itself, since other users of the machine can read a command line, and the CLI never prints it. `--service` must be `https`, except to `localhost` or `127.0.0.1`, and must not carry a user name or password. A command the service refuses exits 1 with the service's error, such as `INSUFFICIENT_SCOPE` with the scopes it needs. When no answer arrives, the CLI reports `CONNECTION_ERROR`, or for a write `OUTCOME_UNKNOWN`, because the write may have applied.

## Daily record of a hosted tree

A tree on a hosted Violet service changes by command, at once, with no pull request. To give it a history a person can read, generate the record workflow:

```bash
violet cicd setup --templates record --node global-base
```

This writes `.github/workflows/tokens-record.yml`. Daily at **05:23 UTC**, and on **Run workflow**, it sends `violet-export-record` for the node to the service's command route and commits the result to the `violet-record` branch (made on the first run, never the default branch) under `violet-record/`, one `<node>.record.json` per node. A file holds the node's settings, every operation it stores in order with its author and time (subtracts, resets and copies too, which `violet-export-tree` refuses), its constraints and the values it resolves to, so `git log -p violet-record` shows each day's changes and their effect on every descendant; changes between two runs share a commit, and the operations are those the tree still stores, so removals and earlier node settings stay in the service's audit log. A day with no change commits nothing. The service address must be `https://`, and the record branch must not be the repository's default branch. The record is for review and history; `violet-import-tree` does not read it. It needs the `VIOLET_API_URL` variable and a `VIOLET_API_KEY` secret with the `export:read` scope; a key bound to a node records only that node's branch. It does not install the CLI.

## Daily rule-check snapshots

Generate the opt-in schedule for a node and its descendants:

```bash
violet cicd setup --templates snapshot --node global-base
```

This writes `.github/workflows/tokens-snapshot.yml`. It runs `violet --db "$VIOLET_DB_PATH" --json snapshot --root global-base` daily at **03:17 UTC**, and supports **Run workflow** in GitHub Actions. The default `cicd setup` templates remain `sync,validate`.

1. Provision a dedicated **Linux self-hosted runner** with the `violet` label and Node 24 or later. Install the CLI version containing this template and its optional `better-sqlite3` driver in a stable location; put `violet` on the runner service's `PATH`. For a workspace build, install dependencies and build `@lushly-dev/violet-cli` and its dependencies, then expose `endpoints/violet-cli/dist/bin.js` as `violet`. Run `violet --version` as the service user to confirm it is reachable.
2. Use the existing live SQLite database containing the nodes to check. Set the repository variable **VIOLET_DB_PATH** (Settings → Secrets and variables → Actions → Variables) to its absolute path on that runner, for example `/srv/violet/violet.db`. Keep the database outside the runner workspace, on durable storage, readable and writable by the runner service user. The job refuses a relative path or a missing file instead of creating an empty database. It checks the live database on each run; it does not import token files from Git.
3. Commit the workflow to the repository's default branch and enable Actions. The job uses no checkout, download, API key or repository permissions. It serializes snapshot jobs with the `violet-snapshot` concurrency group. Use a trusted repository and a dedicated runner with access to this database.
4. In Actions, open **Snapshot Design Token Rules → Run workflow**. Check the **Record rule-check snapshot** log for `success: true`, the expected `data.snapshot.rootId`, and its `takenAt` timestamp. A rule violation is recorded as history; it does not itself fail the job. A missing node or failed command does fail it.
5. On that runner, check the same database and subtree:

   ```bash
   violet --db /srv/violet/violet.db --json trends --root global-base --since 7d
   ```

   `data.summary.history.days` counts days with recorded checks, `first` and `last` give their timestamps, and each day's `recorded` field contains its check counts. Check Actions again after the next scheduled run. GitHub may delay scheduled jobs; they run from the default branch and public repositories can have schedules disabled after inactivity. A green manual run verifies setup; a scheduled run with a new `takenAt` verifies automation.

### File-driven persistence

`--from <dir>` builds a disposable in-memory database from DTCG files and is read-only, with one directory or several. Any mutating command (such as `token override`, `node create`, `constraints set`, `import`, `init`, or `demo seed`, whether invoked directly or via `call` / `mcp call`) fails with `MUTATION_REQUIRES_PERSISTENT_DATABASE` without modifying the files in `<dir>`. `violet --from <dir> snapshot` and `violet --from <dir> call violet-analyze-snapshot` fail with `SNAPSHOT_REQUIRES_PERSISTENT_DATABASE`, including when `--db` is also supplied: `--from` takes precedence and creates a disposable in-memory database. Explicit `--memory` remains for testing and is not durable.

To seed a persistent database from files, build the `violet-import-tree` input with one `{ name, content }` entry per DTCG file (`content` is the file's JSON text), then call it **without `--from`**. For example, in a fresh database:

```bash
violet --db /srv/violet/violet.db call violet-import-tree -i '{"files":[{"name":"global-base.tokens.json","content":"{\"color\":{\"bg\":{\"$type\":\"color\",\"$value\":\"#FFFFFF\"}}}"}]}'
violet --db /srv/violet/violet.db snapshot --root global-base
```

The database becomes the source for scheduled checks. Keep it current through normal Violet commands; changing the original files alone does not update it. `violet-import-tree` creates nodes and is not a recurring sync operation.

### Retention decision (#497)

SQLite and Postgres snapshots are retained **indefinitely**; the memory store also has no pruning, but lasts only as long as its database instance. Automatic pruning is intentionally omitted: these records preserve historical checks, including issues fixed since, and there is no established retention duration or archive/restore interface. Silent deletion would remove evidence from `trends`. Query limits and date ranges restrict reads; they do not delete stored snapshots.

At daily cadence, each scheduled subtree adds about 365 snapshots per year, with size depending on its issue count. Monitor database and backup sizes and keep database-consistent backups (for SQLite, use its backup API or stop writers and checkpoint before copying). Storage is unbounded under this policy; deployments needing a limit should agree on retention and archival requirements before adding deletion.

## License

MIT
