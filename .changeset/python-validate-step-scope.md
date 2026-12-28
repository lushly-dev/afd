---
"afd-python": patch
---

### Fixed

- **`validate_scenario` checks each step's `scope` and `actor`** ([#6249](https://github.com/lushly-dev/afd/issues/6249)). A scope that is not a non-empty string or an object, and an actor with an unknown kind or a field that is not a string, are now errors with the same messages as the YAML parser. A step built in code passes an `ActorKind` string or an `Actor`: a dict, which the runner cannot read, is also refused. Before, all of these were accepted in a scenario built in code.
