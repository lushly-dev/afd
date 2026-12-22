---
"@lushly-dev/specimen": minor
"@lushly-dev/specimen-afd": minor
"@lushly-dev/specimen-cli": minor
---

`specimen brief button text-field` (`specimen-brief` as an AFD command) tells an agent what it needs before it writes markup with a component library: each component's attributes and values, slots, events, usage and accessibility guidance and an example, and the rules they share, each saying what it rests on (#5568). It reads the component pack of the project or of a package it depends on, and runs no browser, server or network. Short names work, a name no library has returns the nearest real ones, `--file` briefs on what a page uses already, and the answer stays under 28,000 bytes, naming whatever it leaves out. `briefComponents` and `executeSpecimenBrief` are the same call as functions.
