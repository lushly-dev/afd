---
"@lushly-dev/afd-testing": patch
---

Check a todo fixture before running any of its commands (#6387). A bad entry in `todos` used to clear every todo before the fixture failed. An entry that isn't an object, has no title, or has a description or priority of the wrong kind now returns an error naming it, such as `todos[0] must be an object`, and nothing runs. The todo adapter's validator makes the same check, so it now also refuses a description that isn't a string, and accepts a null `todos` or `priority`, which have always applied as if left out.
