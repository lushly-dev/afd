---
"@lushly-dev/afd-testing": patch
---

`validateCommandSurface` keeps the output schema of a command declared with `returns` and of one without an input schema, so neither gets a false `missing-output-schema` finding. A suppression that names two commands now matches only a finding with exactly those two: it no longer hides a `naming-collision` or `circular-prerequisite` error that involves three or more, so an error hidden that way is reported again (#6250).
