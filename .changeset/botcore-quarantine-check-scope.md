---
"lushly-botcore": patch
---

### Fixed

- `gate-discipline` `check-test-quarantine.mjs` reads a `<` after a type annotation's `:` in a parameter list or an interface, class or type-alias body as type parameters, not JSX, so `function g(cb: <Row>(r: Row) => Row)` or `interface I { id: string; map: <Row>(r: Row) => Row }` followed later by a `'</Row>'` string no longer hides an `.only` between them. A ternary's, an initializer's or an object literal's `:` is still followed by JSX. A type alias's own type parameters no longer reach a later line (#4254).
- A Playwright `test.skip(condition, reason)` whose `reason` is a plain name counts as a declaration only where a destructured binding of that name can be in scope at the skip. A `const` or `let` binding covers its whole block, a loop variable the block holding the loop, a `var` the file, and a whole destructured parameter its function's block (or the block around the function when the body is an expression or follows a return annotation). Generic and private methods count. A same-named parameter of an unrelated function, a literal passed to a call (`ci ? make({ reason }) : …`, `case pick({ reason }):`), a parameter's default value or its type annotation no longer turn the reason into a skipped test. Where the brackets do not balance, every binding counts file-wide, as before. The names are read once per file (#4254).
- `report-test-changes.mjs` reads JSX only where the check does, never in `.ts`, `.mts` or `.cts` files, for a changed, added or renamed file (a renamed file's old text by its old name), so the two agree on unconditional skips (#4254).
