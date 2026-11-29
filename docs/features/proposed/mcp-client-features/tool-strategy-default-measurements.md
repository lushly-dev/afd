# Default `toolStrategy` measurements under Claude's tool search (#2632)

Measured 2026-11-28 (local PT; 2026-11-29 UTC) for
[#2632](https://github.com/lushly-dev/afd/issues/2632) against `main` at `cf2c66201` (prior to
fast-forwarding this docs-only branch to `d63d12a58`, which changed only the Python CLI). Client:
Claude Code 2.1.332, headless (`claude -p --output-format stream-json --tools ToolSearch`), models
`claude-sonnet-5-5` and `claude-haiku-5-5`, local session. This record follows up
[#2503](https://github.com/lushly-dev/afd/issues/2503)
([tool-search-measurements.md](tool-search-measurements.md)) with the larger sample, second model,
grouped-action tasks, multi-task sessions and real Umbel instance needed to decide whether AFD's
default `toolStrategy` stays `grouped` or moves to `individual` across all four languages. No
default is changed by this document; the decision rests with the owner on `#2632`.

## Method

- **Servers.** All three ran over stdio behind a transparent JSON-RPC proxy (`stdio-proxy.mjs`,
  kept with the benchmark harness and raw session logs in the session scratch directory outside the
  repo; every table figure was independently re-derived from all 368 raw `.claude.ndjson` and
  `.proxy.ndjson` logs during review), changing only `toolStrategy` between runs:
  - **`todo` (19 commands):** the TypeScript todo example (13 todo commands, 3 context, 3
    bootstrap) with an isolated in-memory store per session (`TODO_STORE_TYPE=memory`), pre-seeded
    with two todos (one pending, one completed), approvals and confirmations off. `hybrid` promoted
    `todo-create`, `todo-list`, `todo-get`, `todo-toggle`.
  - **`wide` (100 commands):** a synthetic TypeScript AFD server across 10 domains (`inventory`,
    `shipping`, `billing`, `support`, `crm`, `payroll`, `catalog`, `warehouse`, `returns`,
    `analytics`) × 10 actions (`list`, `get`, `create`, `update`, `delete`, `search`, `export`,
    `archive`, `count`, `summarize`), each with a typed Zod schema. `hybrid` promoted
    `support-search`, `crm-list`, `billing-list`, `inventory-get`.
  - **`umbel` (50 commands):** a local debug build of `endpoints/umbel` (`umbel-first-party` with
    native compiled `memory`, `ideas`, `knowledge`, `context` plugins plus built-in `workspace`,
    `plugins`, `events`, `store`, `bootstrap` commands; confirmations and approvals off). Each
    session received an isolated copy of a pre-seeded workspace containing two memories (including
    a `database-migrations` maintenance window fact) and two `mcp`-tagged ideas. Umbel ships with
    `ToolStrategy::Hybrid` (`endpoints/umbel/src/surfaces/mcp.rs`); a temporary local env override
    (reverted before commit) switched it across all four strategies. For `hybrid`, the benchmark's
    `umbel.toml` configured 6 first-class tools (`ideas-capture`, `ideas-ask`, `ideas-guide`,
    `memory-remember`, `knowledge-search`, `context-bundle`), omitting `knowledge-open` from the
    plugins' 7 default first-class declarations.
- **Client configuration.** Each session ran in a fresh empty temp directory with
  `--strict-mcp-config`, `--no-session-persistence`, and `--tools ToolSearch`, which removes
  Claude Code's coding tools (preventing built-in `Grep`/`Read` noise against local files) while
  keeping `ToolSearch` active under `ENABLE_TOOL_SEARCH=true` and automatically removing it under
  `ENABLE_TOOL_SEARCH=false`.
- **Sample size.** 368 fresh sessions in all (total API cost USD 8.90):
  - 8 no-MCP baselines (`n = 2` per model × tool-search setting): `claude-sonnet-5-5` = 3,017
    (on and off); `claude-haiku-5-5` = 3,837 (on) / 3,838 (off).
  - 160 single-task sessions (tool search on, `n = 5` per cell: `todo` and `wide` across 2
    strategies `individual` and `grouped` = 80; `umbel` across all 4 strategies = 80), targeting
    actions inside group tools (`todo-batch` → `todo-create-batch`, `todo-clear` → `todo-clear`,
    `wide-export` → `billing-export`, `wide-archive` → `inventory-archive`, `umbel-recall` →
    `memory-recall`, `umbel-find` → `ideas-find`). Prompts avoided naming tools or the word "batch".
  - 120 multi-task sessions (tool search on, `n = 5` per server × strategy × model), each running
    four distinct operations in one session:
    - `todo-multi`: list todos, add two todos together, remove completed todos, fetch stats.
    - `wide-multi`: monthly shipment summary, CSV invoice export since 2026-10-01 including archived,
      dry-run archive of inventory >90 days, count pending pay runs.
    - `umbel-multi`: recall `database migrations` from memory, find held ideas tagged `mcp`, remember
      a new semantic fact (`subject: "release-freeze"`, `tags: ["release"]`), and read `ideas-guide`.
  - 80 tool-search-off sessions (`ENABLE_TOOL_SEARCH=false`, `claude-sonnet-5-5`, `n = 5` per cell)
    covering `wide` (`wide-export`, `wide-multi`) and `umbel` (`umbel-recall`, `umbel-multi`) across
    all four strategies.
- **Metrics.** Same definitions as `#2503`, plus `MCP err` (total `tools/call` responses with
  `isError: true`, JSON-RPC error, or AFD `success: false` across the 5 sessions) and `Meta` (mean
  `afd-*` meta-tool, bootstrap and context calls per session). `Start` is the first assistant
  turn's total input tokens minus the matching model + tool-search no-MCP baseline. `Session input`
  is total input + cache creation + cache read tokens across the session (reported as `mean
  (median)`). `OK` verifies from the wire log that the requested outcome(s) reached the server and
  succeeded.
- **Cost caveat.** As in `#2503`, `USD` includes prompt-cache creation writes and depends on
  concurrency and cache warmth (for example, in tool-search-off `wide-export`, cold cache writes
  in parallel runs pushed `grouped` to USD 0.085 while warm reads kept `individual` at USD 0.030
  despite nearly identical token counts). `Calls` and `Session input` compare strategies cleanly;
  token totals are unaffected by cache hit rate.

### Wire surface (`tools/list`)

Measured directly from the session proxy logs (`Buffer.byteLength(JSON.stringify({ tools }))`):

| Server | Strategy | Listed tools | `tools` JSON bytes | Grouped inline `params.anyOf` notes |
| --- | --- | ---: | ---: | --- |
| todo | grouped | 7 | 30,645 | `todo` (13) `anyOf: true`, `bootstrap` (6) `anyOf: true` |
| todo | individual | 24 | 37,884 | — |
| todo | hybrid | 12 | 14,375 | 4 first-class |
| todo | lazy | 8 | 6,651 | 5 meta + 3 context |
| wide | grouped | 15 | 77,977 | 10 groups × 10 actions, all `anyOf: true` (+68% bytes vs `individual`) |
| wide | individual | 105 | 46,341 | — |
| wide | hybrid | 9 | 7,309 | 4 first-class |
| wide | lazy | 5 | 5,831 | 5 meta |
| umbel | grouped | 14 | 85,437 | `memory` (8) **`anyOf: false`**, `knowledge` (17) **`anyOf: false`**, `ideas` (10) `anyOf: true` (+25% bytes vs `individual`) |
| umbel | individual | 55 | 68,442 | — |
| umbel | hybrid | 11 | 17,570 | 6 first-class |
| umbel | lazy | 5 | 5,951 | 5 meta |

Two structural properties of `grouped` appear on the wire before any LLM runs:

1. **Schema budget cliff (`8,192` characters in `spec/tool-strategies.md`;
   `GROUPED_PARAMS_SCHEMA_BUDGET = 8_192` UTF-16 code units across TS, Python, Rust and C++).**
   On Umbel under `grouped`, both `memory` (8 actions) and `knowledge` (17 actions) exceed 8,192
   characters, so `grouped` omits `params.anyOf` and sets `params.description` to `"Parameters for
   the action: see _meta.actions[].inputSchema, or call afd-detail with the action's command
   name"`. Because `ToolSearch` results are opaque `tool_reference` blocks, the logs cannot inspect
   what Claude Code injects directly, but Haiku guessing wrong field names on `memory-remember`
   implies Claude Code does not surface `_meta.actions` in model tool definitions.
2. **Wire duplication and structural action-name collisions.** Because `grouped` duplicates schemas
   in both `params.anyOf` and `_meta.actions`, its `tools` JSON is 68% larger than `individual` on
   `wide` and 25% larger on `umbel`. On `umbel` under `grouped`, differently prefixed commands in
   the same category also collapse to duplicate action names (`workspace`: 5 commands → 3 enum
   values `show`, `list`, `doctor` colliding `workspace-show`/`auth-show` and
   `usage-list`/`space-list`; `plugins`: 3 commands → 2 enum values `list`, `show` colliding
   `plugin-list`/`skill-list`), which would trigger `AMBIGUOUS_ACTION` if invoked (not exercised by
   the tasks in this run).

## Results

### Single-task grouped-action suite (tool search on, `n = 5` per cell)

| Task | Strategy | Model | Start | Calls (med) | MCP | MCP err | Meta | OK | Session input (med) | USD |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| todo-batch | individual | sonnet-5-5 | 1,603 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 14,978 (14,978) | 0.019 |
| todo-batch | grouped | sonnet-5-5 | 1,392 | 2.2 (2.0) | 1.2 | 0 | 0.4 | 5/5 | 20,113 (19,562) | 0.029 |
| todo-batch | individual | haiku-5-5 | 1,604 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 17,578 (17,577) | 0.001 |
| todo-batch | grouped | haiku-5-5 | 1,393 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 22,976 (23,119) | 0.002 |
| todo-clear | individual | sonnet-5-5 | 1,571 | 2.4 (2.0) | 1.4 | 0 | 0.0 | 5/5 | 17,643 (15,509) | 0.020 |
| todo-clear | grouped | sonnet-5-5 | 1,360 | 2.4 (2.0) | 1.4 | 0 | 0.0 | 5/5 | 22,219 (19,658) | 0.029 |
| todo-clear | individual | haiku-5-5 | 1,573 | 3.8 (4.0) | 2.8 | 0 | 0.0 | 5/5 | 26,468 (26,551) | 0.002 |
| todo-clear | grouped | haiku-5-5 | 1,362 | 3.8 (4.0) | 2.8 | 0 | 0.0 | 5/5 | 34,661 (34,940) | 0.002 |
| wide-export | individual | sonnet-5-5 | 2,550 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 17,461 (17,463) | 0.023 |
| wide-export | grouped | sonnet-5-5 | 1,379 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 17,543 (17,706) | 0.025 |
| wide-export | individual | haiku-5-5 | 2,553 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 20,921 (20,777) | 0.002 |
| wide-export | grouped | haiku-5-5 | 1,381 | 2.2 (2.0) | 1.2 | 0 | 0.2 | 5/5 | 22,645 (20,983) | 0.002 |
| wide-archive | individual | sonnet-5-5 | 2,551 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 17,535 (17,433) | 0.022 |
| wide-archive | grouped | sonnet-5-5 | 1,378 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 17,728 (17,728) | 0.025 |
| wide-archive | individual | haiku-5-5 | 2,552 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 20,868 (20,986) | 0.002 |
| wide-archive | grouped | haiku-5-5 | 1,379 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 20,950 (20,960) | 0.002 |
| umbel-find | individual | sonnet-5-5 | 2,192 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 17,584 (17,583) | 0.025 |
| umbel-find | grouped | sonnet-5-5 | 1,574 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 21,421 (21,294) | 0.034 |
| umbel-find | lazy | sonnet-5-5 | 1,461 | 4.0 (4.0) | 3.0 | 0 | 3.0 | 5/5 | 31,537 (31,535) | 0.033 |
| umbel-find | hybrid | sonnet-5-5 | 1,560 | 4.4 (4.0) | 3.4 | 0 | 3.0 | 5/5 | 36,468 (37,049) | 0.039 |
| umbel-find | individual | haiku-5-5 | 2,193 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 20,390 (20,320) | 0.002 |
| umbel-find | grouped | haiku-5-5 | 1,577 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 25,047 (24,843) | 0.002 |
| umbel-find | lazy | haiku-5-5 | 1,462 | 4.0 (4.0) | 3.0 | 0 | 3.0 | 5/5 | 36,137 (36,123) | 0.002 |
| umbel-find | hybrid | haiku-5-5 | 1,563 | 4.0 (4.0) | 3.0 | 0 | 3.0 | 5/5 | 36,078 (36,642) | 0.002 |
| umbel-recall | individual | sonnet-5-5 | 2,194 | 2.2 (2.0) | 1.2 | 0 | 0.0 | 5/5 | 19,970 (19,845) | 0.031 |
| umbel-recall | grouped | sonnet-5-5 | 1,576 | 2.2 (2.0) | 1.2 | 0 | 0.2 | 5/5 | 17,278 (16,140) | 0.024 |
| umbel-recall | lazy | sonnet-5-5 | 1,463 | 3.8 (4.0) | 2.8 | 0 | 2.8 | 5/5 | 30,683 (32,462) | 0.034 |
| umbel-recall | hybrid | sonnet-5-5 | 1,563 | 4.8 (5.0) | 3.0 | 0 | 1.0 | **4/5** | 31,363 (34,650) | 0.038 |
| umbel-recall | individual | haiku-5-5 | 2,195 | 2.4 (2.0) | 1.4 | 0 | 0.0 | 5/5 | 21,933 (20,923) | 0.002 |
| umbel-recall | grouped | haiku-5-5 | 1,578 | 2.0 (2.0) | 1.0 | 0 | 0.0 | 5/5 | 19,033 (19,578) | 0.002 |
| umbel-recall | lazy | haiku-5-5 | 1,464 | 3.8 (4.0) | 2.8 | 0 | 2.8 | 5/5 | 34,976 (36,888) | 0.002 |
| umbel-recall | hybrid | haiku-5-5 | 1,564 | 5.0 (5.0) | 3.4 | 0 | 0.6 | **2/5** | 37,936 (29,601) | 0.003 |

### Multi-task sessions (4 tasks per session, tool search on, `n = 5` per cell)

| Task | Strategy | Model | Start | Calls (med) | MCP | MCP err | Meta | OK | Session input (med; range) | USD |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| todo-multi | **individual** | sonnet-5-5 | 1,646 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | **33,266** (30,931; 30.9k–36.8k) | 0.031 |
| todo-multi | grouped | sonnet-5-5 | 1,434 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | 48,058 (48,868; 46.8k–48.9k) | 0.043 |
| todo-multi | hybrid | sonnet-5-5 | 1,509 | 6.6 (7.0) | 5.6 | 0 | 4.6 | 5/5 | 51,260 (49,683; 45.7k–59.2k) | 0.047 |
| todo-multi | lazy | sonnet-5-5 | 1,446 | 7.0 (7.0) | 6.0 | 0 | 6.0 | 5/5 | 62,069 (59,915; 58.4k–69.8k) | 0.053 |
| todo-multi | **individual** | haiku-5-5 | 1,647 | 5.2 (5.0) | 4.2 | 0 | 0.0 | 5/5 | **38,961** (36,198; 35.6k–44.0k) | 0.002 |
| todo-multi | grouped | haiku-5-5 | 1,436 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | 48,120 (46,979; 43.0k–55.6k) | 0.003 |
| todo-multi | hybrid | haiku-5-5 | 1,510 | 9.2 (9.0) | 8.2 | 0 | 5.2 | 5/5 | 67,515 (69,689; 59.8k–77.9k) | 0.003 |
| todo-multi | lazy | haiku-5-5 | 1,450 | 7.6 (7.0) | 6.6 | 0 | 6.6 | 5/5 | 74,087 (76,856; 59.2k–81.9k) | 0.003 |
| wide-multi | **individual** | sonnet-5-5 | 2,615 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | **19,180** (19,180; 19.2k–19.2k) | 0.031 |
| wide-multi | grouped | sonnet-5-5 | 1,443 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | 25,866 (25,876; 25.8k–25.9k) | 0.048 |
| wide-multi | lazy | sonnet-5-5 | 1,327 | 4.6 (4.0) | 3.6 | 0 | 3.6 | 5/5 | 42,740 (43,054; 41.5k–43.1k) | 0.053 |
| wide-multi | hybrid | sonnet-5-5 | 1,387 | 4.0 (4.0) | 3.0 | 0 | 3.0 | 5/5 | 43,482 (43,362; 43.4k–44.0k) | 0.053 |
| wide-multi | **individual** | haiku-5-5 | 2,617 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | **26,649** (22,033; 22.0k–44.9k) | 0.002 |
| wide-multi | hybrid | haiku-5-5 | 1,388 | 5.8 (7.0) | 4.8 | 0 | 4.8 | 5/5 | 49,203 (50,887; 43.6k–51.1k) | 0.003 |
| wide-multi | grouped | haiku-5-5 | 1,444 | 5.0 (5.0) | 4.0 | 0 | 3.2 | 5/5 | 49,486 (49,811; 34.5k–62.4k) | 0.004 |
| wide-multi | lazy | haiku-5-5 | 1,329 | 5.8 (4.0) | 4.8 | 0 | 4.8 | 5/5 | 55,564 (50,709; 50.6k–75.2k) | 0.004 |
| umbel-multi | **individual** | sonnet-5-5 | 2,300 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | **27,128** (25,230; 25.2k–34.8k) | 0.051 |
| umbel-multi | grouped | sonnet-5-5 | 1,681 | 6.2 (6.0) | 5.2 | 0 | 1.0 | 5/5 | 44,104 (39,756; 38.4k–52.9k) | 0.065 |
| umbel-multi | lazy | sonnet-5-5 | 1,567 | 4.0 (4.0) | 3.0 | 0 | 3.0 | 5/5 | 48,878 (48,877; 48.8k–48.9k) | 0.071 |
| umbel-multi | hybrid | sonnet-5-5 | 1,667 | 8.2 (8.0) | 7.0 | 1 | 5.0 | 5/5 | 64,084 (65,443; 51.4k–79.9k) | 0.075 |
| umbel-multi | **individual** | haiku-5-5 | 2,300 | 5.0 (5.0) | 4.0 | 0 | 0.0 | 5/5 | **51,699** (50,134; 38.6k–60.0k) | 0.003 |
| umbel-multi | hybrid | haiku-5-5 | 1,670 | 8.4 (8.0) | 7.2 | 0 | 5.0 | 5/5 | 77,064 (88,334; 42.7k–92.0k) | 0.005 |
| umbel-multi | lazy | haiku-5-5 | 1,570 | 7.8 (8.0) | 6.8 | 0 | 6.8 | 5/5 | 81,495 (83,352; 64.4k–91.7k) | 0.005 |
| umbel-multi | grouped | haiku-5-5 | 1,684 | 7.8 (8.0) | 6.8 | **2** | 4.0 | 5/5 | 81,934 (82,039; 69.0k–95.0k) | 0.005 |

Note on `todo-multi` (Haiku): in 4 of 5 `individual` runs and 1 of 5 `hybrid` runs, after step 1
(`todo-list`) returned the single completed todo's ID, Haiku removed it with `todo-delete-batch`
or `todo-delete` instead of `todo-clear`; step 4 (`todo-stats`) confirmed `total: 3, completed: 0`,
so these count as OK under `#2503`'s server-outcome criterion.

### Tool search off (`ENABLE_TOOL_SEARCH=false`, `claude-sonnet-5-5`, `n = 5` per cell)

| Task | Strategy | Start | Calls (med) | MCP | MCP err | Meta | OK | Session input (med) | USD |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| wide-export | lazy | 2,763 | 3.0 (3.0) | 3.0 | 0 | 3.0 | 5/5 | **25,573** (25,575) | 0.023 |
| wide-export | hybrid | 3,288 | 3.0 (3.0) | 3.0 | 0 | 3.0 | 5/5 | 27,817 (27,820) | 0.024 |
| wide-export | individual | 16,449 | 1.0 (1.0) | 1.0 | 0 | 0.0 | 5/5 | 39,173 (39,172) | 0.030 |
| wide-export | grouped | 16,793 | 1.0 (1.0) | 1.0 | 0 | 0.0 | 5/5 | 39,882 (39,886) | 0.085 |
| wide-multi | lazy | 2,825 | 3.0 (3.0) | 3.0 | 0 | 3.0 | 5/5 | **37,467** (36,842) | 0.043 |
| wide-multi | hybrid | 3,353 | 3.0 (3.0) | 3.0 | 0 | 3.0 | 5/5 | 38,183 (38,942) | 0.041 |
| wide-multi | individual | 16,512 | 4.0 (4.0) | 4.0 | 0 | 0.0 | 5/5 | 39,989 (39,988) | 0.024 |
| wide-multi | grouped | 16,858 | 4.0 (4.0) | 4.0 | 0 | 0.0 | 5/5 | 40,751 (40,727) | 0.039 |
| umbel-recall | lazy | 3,030 | 2.0 (2.0) | 2.0 | 0 | 2.0 | 5/5 | **20,538** (20,540) | 0.026 |
| umbel-recall | grouped | 9,858 | 1.2 (1.0) | 1.2 | 0 | 0.0 | 5/5 | 26,435 (26,351) | 0.028 |
| umbel-recall | hybrid | 7,149 | 3.6 (4.0) | 3.4 | 0 | 2.0 | 5/5 | 44,004 (46,248) | 0.038 |
| umbel-recall | individual | 23,358 | 1.0 (1.0) | 1.0 | 0 | 0.0 | 5/5 | 53,494 (53,496) | 0.041 |
| umbel-multi | lazy | 3,136 | 3.2 (3.0) | 3.2 | 0 | 3.2 | 5/5 | **43,342** (44,019) | 0.062 |
| umbel-multi | grouped | 9,964 | 4.6 (5.0) | 4.6 | 0 | 0.6 | 5/5 | 45,998 (46,342) | 0.041 |
| umbel-multi | hybrid | 7,253 | 6.4 (6.0) | 6.0 | 0 | 3.8 | **4/5** | 54,984 (51,259) | 0.048 |
| umbel-multi | individual | 23,464 | 4.0 (4.0) | 4.0 | 0 | 0.0 | 5/5 | 55,834 (55,834) | 0.036 |

## What it shows

- **Under tool search, `individual` beats `grouped` across both models and all three servers, with
  decisive separation on multi-task sessions.** In head-to-head comparisons across all 18
  tool-search-on cells (9 tasks × 2 models, 180 sessions), `individual` had lower mean session
  input in **16 of 18 cells**: `wide-export` and `wide-archive` single-task cells were essentially
  tied (0.4%–1.1% on three cells; 7.6% mean / 1.0% median on `wide-export` Haiku from one grouped
  fallback, with overlapping ranges at `n = 5`), `todo` and `umbel-find` single-task cells favored
  `individual` by 18%–26%, and **`individual` won every multi-task cell (`6/6`) by 19% to 46%**:
  - `todo-multi`: **-30.8%** on Sonnet (33,266 vs 48,058; non-overlapping ranges) and **-19.0%** on
    Haiku (38,961 vs 48,120).
  - `wide-multi`: **-25.8%** on Sonnet (19,180 vs 25,866; non-overlapping ranges) and **-46.1%** on
    Haiku (26,649 vs 49,486).
  - `umbel-multi`: **-38.5%** on Sonnet (27,128 vs 44,104; non-overlapping ranges) and **-36.9%**
    on Haiku (51,699 vs 81,934; non-overlapping ranges).
- **Zero fallback and zero errors on `individual`.** Across all **110 `individual` sessions** (60
  single-task + 30 multi-task + 20 tool-search-off), `individual` made **0.0 meta-tool calls**, hit
  **0 MCP errors**, and succeeded **110/110**.
- **Why `grouped` loses under tool search — three distinct mechanisms observed on the wire:**
  1. **Over-fetching sibling schemas on `ToolSearch`.** `individual` pays a small one-time start
     premium for deferred names (+211 tokens on `todo`, +618 on `umbel`, +1,172 on `wide`), then
     loads only the exact command schema(s) needed. `grouped` loads the entire group's `anyOf`
     mega-schema whenever `ToolSearch` selects a group (all 13 `todo` actions for one call; all 40
     actions across 4 groups in `wide-multi`), erasing its start-token edge within a single task
     and compounding it across multi-task sessions.
  2. **The 8,192-character `params.anyOf` budget cliff on real servers.** Under `grouped` on Umbel,
     `memory` (8 actions) and `knowledge` (17 actions) exceed 8,192 characters, so `grouped` strips
     `params.anyOf`. In `umbel-recall` alone (the only 2/18 cells where `grouped` had lower input),
     `{ query }` was guessable without a schema, so the stripped schema saved ~2.7k–2.9k tokens.
     The moment a command with non-obvious required fields entered (`memory-remember`, requiring
     `class`, `subject`, `text`, in `umbel-multi`), `grouped` broke down: Sonnet had to call
     `afd-detail` first (+1.2 MCP calls, +63% session input), and in the two Haiku runs that called
     the `memory` group tool directly (r3 and r4), Haiku guessed wrong field names (`statement`,
     `fact`) and triggered `VALIDATION_ERROR` retries before succeeding.
  3. **Smaller-model meta-tool fallback when action names are hidden.** Even when every group kept
     `params.anyOf` (`wide-multi`), Haiku bypassed grouped tools for `afd-discover` → `afd-detail`
     → `afd-batch`/`afd-call` in 4 of 5 runs (mean 3.2 meta calls, 49,486 input tokens), and did
     the same in 3 of 5 `umbel-multi` runs (r1, r2, r5), because Claude's deferred tool list shows
     `mcp__wide__shipping` rather than `mcp__wide__shipping-summarize`. With `individual`, Haiku
     selected all four tools directly in 5/5 runs on both servers (0.0 meta calls).
- **Without tool search, `grouped` is not a reliable token-bounding strategy — `lazy` is.** On
  `wide` (100 commands, all groups under budget), `grouped` started *larger* than `individual`
  (16,793 vs 16,449 tokens) and used more session input on both `wide-export` and `wide-multi`. On
  `umbel`, `grouped` saved start tokens over `individual` (9,858 vs 23,358) only by stripping
  `params.anyOf` from `memory` and `knowledge`. Meanwhile **`lazy`** kept start cost bounded at
  2,763–3,136 tokens on both servers and produced the lowest session input in all four
  tool-search-off cells (`wide-export`, `wide-multi`, `umbel-recall`, `umbel-multi`). Note that
  the baseline here used `--tools ToolSearch` (~3k baseline tokens vs ~38k in `#2503`), so extra
  meta-tool turns re-read less context; in a heavy coding session with ~40k+ baseline tokens, extra
  turns cost more, making `individual` competitive for small catalogs even without tool search.
- **`hybrid` showed a visibility-bias failure mode on real servers — directly relevant to Umbel.**
  Umbel ships with `ToolStrategy::Hybrid` today. Across `umbel-recall` (tool search on), `hybrid`
  failed **4/10** sessions (3/5 Haiku, 1/5 Sonnet): seeing first-class search tools
  (`knowledge-search`, `context-bundle`) led models to stop after getting zero hits there instead
  of calling `afd-discover` to find `memory-recall`. The same pattern caused the single failure in
  `umbel-multi` (`ts-off`, r4), where Sonnet called first-class `ideas-ask` instead of discovering
  `ideas-find`. Every other strategy (`individual`, `grouped`, `lazy`) was 100% OK across all
  tasks (`110/110` `individual`, `110/110` `grouped`, `70/70` `lazy`).

## Recommendation

1. **Move AFD's default `toolStrategy` from `grouped` to `individual` across all four languages
   (TypeScript, Python, Rust, C++) and `spec/tool-strategies.md`** (high confidence).
   - Under Claude's tool search (now default in Claude Code), `individual` beats `grouped` in 16/18
     cells and all 6/6 multi-task cells (-19% to -46% session input), runs with 0 meta-tool
     fallbacks and 0 validation errors on both Sonnet 5.5 and Haiku 5.5 (110/110 OK), preserves
     per-command MCP `annotations` (which `grouped` strips), avoids the 8,192-character
     `params.anyOf` budget cliff on large plugins, and avoids structural `AMBIGUOUS_ACTION`
     collisions (`workspace`, `plugins`).
   - Moving the default is a **breaking surface change** for servers that relied on the implicit
     default `grouped` tool names; if approved on `#2632`, ship it across all four languages and
     `spec/tool-strategies.md` together with a changeset / migration note pointing servers that
     explicitly want grouping to `toolStrategy: 'grouped'`.
2. **Document `lazy` — not `grouped` — as the bounded strategy for clients without tool search or
   for catalogs too large to list even as deferred names.** `grouped` fails to bound startup tokens
   when schemas stay inline (`wide`: 16,793 tokens > `individual`'s 16,449) and degrades discovery
   when schemas overflow the 8,192-character budget (`umbel`). `lazy` holds startup cost near ~3k
   tokens regardless of catalog size and won every tool-search-off cell here.
3. **Document the `hybrid` visibility-bias caveat and revisit Umbel's shipped `hybrid` surface.**
   When configuring `firstClassTools` on `hybrid`, avoid promoting only a subset of overlapping
   search/read commands (e.g., `knowledge-search` without `memory-recall`, or `ideas-ask` without
   `ideas-find`), or models may stop at the promoted tool instead of calling `afd-discover`. Track
   re-evaluating Umbel's default `ToolStrategy::Hybrid` (or its `first_class_tools` list, including
   `memory-recall` / `ideas-find`) as a follow-up once `#2632` is decided.

## Not measured

- **Non-Claude MCP clients** (Codex, Cursor, VS Code Copilot) and their tool-loading or
  tool-search behaviors.
- **ToolSearch ranking alongside Claude Code's built-in tools.** Passing `--tools ToolSearch`
  removed Claude Code's own deferred coding tools so `ToolSearch` ranked only the MCP server's
  tools; ranking with 20+ built-in deferred tools present was not re-tested here.
- **Very large catalogs (>200 commands)** where even deferred tool names under tool search grow
  large enough to cross over to `lazy`.
- **Interactive multi-turn coding sessions** with 30k–100k tokens of pre-existing conversation and
  built-in coding tools, where each extra round-trip (as in `lazy`, `hybrid`, or `grouped`'s
  `afd-detail` fallbacks) carries a larger per-turn context penalty than in this clean harness.
