---
"afd-spec": patch
---

[`tool-strategies.md`](./tool-strategies.md), "Options and defaults": the default strategy is now `individual` in every language ([#2632](https://github.com/lushly-dev/afd/issues/2632), decided 2026-11-29), with a new "Choosing a strategy" section: `grouped` is an explicit opt-in whose list is unchanged, and `lazy` is the bounded list for clients without tool search. "Routing" step 2: a grouped tool name now routes under every strategy when no exposed command has the name (under `grouped` it is still checked first), so a call written for a grouped server works whichever list is served. Hidden commands count for neither the name nor the group. No call that worked before fails, except one to a name that is both an exposed command's and a group's, on a server that relied on the grouped default, which now runs that command; and no list, vector or fixture changes; the todo conformance case `tool_list_grouped` now runs against backends that opt into `grouped`. The version stays `1.0-rc`.

[`tool-strategies.md`](./tool-strategies.md), "Routing": `AMBIGUOUS_ACTION` is returned in every language when a grouped action matches more than one command; the page said only TypeScript and Rust, but Python and C++ already return it. Wording only.
