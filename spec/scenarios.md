# Scenario evaluator and step context

How AFD's JTBD scenario runner parses, validates, executes and evaluates scenario steps: partial
list matching ([F1](#partial-list-matching)), unified path lookup, step-level `actor` and
`scope` overrides ([F10](#step-level-actor-and-scope)), a step's `_meta` with assertions on
result metadata ([#3198](#step-meta-and-expectmetadata)), and assertions on `warnings`,
`alternatives`, `sources`, and `error.details`
([#5257](#result-fields-warnings-alternatives-sources-and-errordetails)).

`tooling.testing` sits outside the core wire contract (`spec/registry.json`, `outsideContract`).
TypeScript (`@lushly-dev/afd-testing`) and Python (`afd.testing.scenarios`) implement the scenario
runner; Rust and C++ are N/A by design (Parity Closure Decision D6: Rust and C++ servers are
exercised through the TypeScript CLI and scenario runner over MCP).

**MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in RFC 2119.

## Partial list matching

When an expected array literal holds objects, the received value MUST be an array of the same
length. Items match in order. A string of the same length fails at the array path, for example
`data.items expected an array, received string`. An explicit `length` matcher still accepts strings.
An array of plain values compares whole. To assert properties of a list without pinning every
element or ordering, a data expectation MAY use a matcher object combining any of the following
keys with existing matchers (`equals`, `contains`, `matches`, `exists`, `notExists`, `length`,
`includes`, `gte`, `lte`, `between`):

| Matcher | Expected value | Rule |
| --- | --- | --- |
| `containsMatch` | Any sub-expectation (partial object, matcher, nested array, or literal) | Actual MUST be an array and at least one element MUST satisfy the sub-expectation under normal value evaluation |
| `containsAll` | An array of sub-expectations | Actual MUST be an array and there MUST exist a one-to-one (distinct-element) assignment matching every sub-expectation in `containsAll` to a distinct element of actual, regardless of order or extra elements. An empty `containsAll: []` passes on any array |
| `notContainsMatch` | Any sub-expectation | Actual MUST be an array and NO element may satisfy the sub-expectation |
| `every` | Any sub-expectation | Actual MUST be an array and EVERY element MUST satisfy the sub-expectation (passes vacuously on `[]`; pair with `minLength: 1` to require non-empty) |
| `minLength` | Non-negative integer | Actual MUST be an array or string with `length >= minLength` |
| `maxLength` | Non-negative integer | Actual MUST be an array or string with `length <= maxLength` |

### Rules

1. **Composability.** Multiple matcher keys in one matcher object (for example
   `{ minLength: 2, containsMatch: { id: "theme", value: "dark" }, notContainsMatch: { secret: true } }`)
   MUST all be evaluated; the assertion passes only if every key passes.
2. **Strict matcher validation.** A matcher object MUST NOT mix matcher keys with non-matcher field
   keys. Sub-expectations inside `containsMatch`, `notContainsMatch`, `every`, and each element of
   `containsAll` MUST be validated recursively; malformed expectations MUST fail with
   `InvalidExpectationError`.
3. **Non-negative integer bounds and string length unit.** `minLength` and `maxLength` MUST reject
   booleans, negative numbers, floats, NaN/Infinity, and non-numbers as `InvalidExpectationError`.
   `containsAll` MUST reject non-arrays as `InvalidExpectationError`. On strings, `length`,
   `minLength`, and `maxLength` count **Unicode scalar values (code points)**, so `"🌱"` has
   length `1` in every language.
4. **Unified path lookup.** Dotted data paths in both expectations and step references MUST resolve
   bracket array indexes (`items[0].name`, `line-items[0].name`, `items.[0].name`), numeric dot
   segments (`items.0.name`, `line-items.0.name`), and array `.length` identically.

## Step-level `actor` and `scope`

A scenario step MAY declare `actor` and/or `scope` to change who calls or which scope applies
mid-scenario without host-specific runner directives:

```yaml
steps:
  - command: settings-set
    actor:
      kind: human
      id: user-alice
      label: Alice
    scope:
      workspace: personal
    input: { key: theme, value: dark }
    expect: { success: true }

  - command: settings-get
    actor: agent
    scope: workspace:personal
    input: { key: theme }
    expect:
      success: true
      data: { value: dark }
```

### Rules

1. **`actor` forms.** A step's `actor` MUST be either:
   - a shorthand `ActorKind` string (`"human"`, `"agent"`, `"service"`, `"script"`, or `"test"`),
     normalized to `{ kind: "<actorKind>" }`; or
   - an object `{ kind, id?, label?, onBehalfOf? }` where `kind` is a valid `ActorKind`, every
     present optional field is a string, and no unknown keys are present.
   Any other value MUST be rejected when parsing or validating the scenario.
2. **`scope` forms.** A step's `scope` MUST be either a non-empty string or a plain JSON object.
   Null, booleans, numbers, arrays, and empty/whitespace-only strings MUST be rejected when parsing
   or validating the scenario.
3. **Precedence and isolation.** For a step:
   - Effective actor: `step.actor` > executor default `context.actor` > `{ kind: "test" }`.
   - Effective scope: `step.scope` > executor default `context.scope` (TypeScript) /
     `context.extra["scope"]` (Python).
   - Step-level `actor` and `scope` apply ONLY to that step and MUST NOT leak to subsequent steps
     or mutate the executor's base context.
   - Object values in `step.scope` and `step.actor` MUST be copied per invocation so handler
     mutation cannot corrupt subsequent retries.
4. **Recovery follow-ups.** When a refused step defines `follow`, every follow-up call
   (`call`, `thenRetry`, `fix-input`, `retry`) MUST inherit the refused step's `actor` and `scope`.
5. **Step references.** `${{ steps[i]... }}` references in `step.scope` (string or object values)
   and `step.actor` string fields (`id`, `label`, `onBehalfOf`) MUST resolve using the same
   reference resolver as `step.input`. After resolution, `step.actor` string fields MUST remain
   strings and `step.scope` MUST remain a non-empty string or plain JSON object; any other resolved
   value MUST fail the step before dispatch.
6. **Unsupported transports.** An executor that forwards steps over a transport where per-step
   `actor` or `scope` cannot be applied (such as a subprocess CLI or remote MCP client) MUST reject
   a step carrying `actor` or `scope` with an error rather than running it silently without the
   requested identity or scope.

## Step `meta` and `expect.metadata`

A step MAY declare `meta`, the `_meta` values its call carries, and an expectation MAY declare
`metadata`, assertions on the result's `metadata`. Together they let a job send a keyed call twice
([`spec/idempotency.md`](./idempotency.md)) and check that the repeat was answered from the store:

```yaml
steps:
  - command: todo-create
    input: { title: Thin the carrots }
    meta: { dev.afd/idempotencyKey: thin-the-carrots-1 }
    expect: { success: true }

  - command: todo-create
    input: { title: Thin the carrots }
    meta: { dev.afd/idempotencyKey: thin-the-carrots-1 }
    expect:
      success: true
      data: { id: "${{ steps[0].data.id }}" }
      metadata: { idempotentReplay: true }
```

### Rules

1. **`meta` form.** A step's `meta` MUST be a plain JSON object keyed by `_meta` key. Any other
   value MUST be rejected when parsing or validating the scenario. The runner does not check the
   keys or their values: the server does, as it would for any caller.
2. **Delivery.** An executor that calls over MCP MUST send `meta` as the request's `_meta`. An
   in-process executor MUST hand it to its handler, and MUST also deliver
   `dev.afd/idempotencyKey` as the context's idempotency key, as an in-process caller does
   ([K1](./idempotency.md)). Each call gets its own copy, and `meta` applies only to its step.
3. **Step references.** `${{ steps[i]... }}` references in `meta` MUST resolve with the same
   resolver as `input`.
4. **Recovery follow-ups.** A `follow` call that repeats the refused call unchanged (`retry`, or
   the repeat after a `call` with `thenRetry`) MUST send the step's `meta` again. The recovery's
   own `call` and a `fix-input` repeat, whose input differs, MUST NOT: an idempotency key is bound
   to one command and input.
5. **Unsupported transports.** An executor that cannot send `_meta` (such as a subprocess CLI)
   MUST reject a step carrying `meta` with an error rather than run it without them.
6. **`expect.metadata`.** It MUST be a plain JSON object of assertions, checked like `data` (each
   named field matches, matchers and dotted paths allowed, other fields ignored) against
   `result.metadata`, on a success or a failure. A malformed assertion MUST fail parsing.

Both TypeScript ([#3198](https://github.com/lushly-dev/afd/issues/3198)) and Python
([#3398](https://github.com/lushly-dev/afd/issues/3398)) implement these rules and resolve step
references in `expect`, `follow.expect`, and `follow.retry`.

## Result fields (`warnings`, `alternatives`, `sources`, and `error.details`)

An expectation MAY assert on the result's array-valued UX fields (`warnings`, `alternatives`,
`sources`, on both successes and failures) and on `error.details` (when `success` is `false`):

1. **`warnings`, `alternatives`, and `sources`.** Each MUST be an array of item assertions, a
   matcher object (all keys matcher keys), or (at parse/validation time) an exact
   `${{ steps[i]... }}` reference. Explicit `null`, bare YAML keys, non-matcher objects (including
   `{}`), and other scalars MUST be rejected at parse time and with `InvalidExpectationError`.
   Evaluating a missing field MUST fail collection matchers and array assertions (including `[]`),
   while `{ notExists: true }` passes.
2. **`error.details`.** It MUST be a plain object of field assertions (supporting dotted paths and
   nested matchers), a matcher object, or (at parse/validation time) an exact `${{ steps[i]... }}`
   reference. Explicit `null`, bare YAML keys, arrays, and scalars MUST be rejected. A matcher
   object evaluates directly against `result.error.details` (so `{ notExists: true }` passes when
   `details` is absent); field assertions require `result.error.details` to exist and fail on path
   `error.details` when it is absent or `null`.
3. **Step references and `follow`.** `${{ steps[i]... }}` references MUST resolve in `warnings`,
   `alternatives`, `sources`, and `error.details` on step expectations as well as `follow.expect`
   and `follow.retry`. A whole-block reference resolving to `null` or a wrong type MUST fail
   validation rather than silently pass.

Both TypeScript and Python ([#5257](https://github.com/lushly-dev/afd/issues/5257)) implement these
rules.

## Conformance

[`spec/scenarios.json`](./scenarios.json) is specification-authored and loaded by both TypeScript
(`packages/testing/src/runner/scenario-vectors.test.ts`) and Python
(`python/tests/test_scenario_vectors.py`). It pins:

- `matchers`: valid pass/fail cases for `containsMatch`, `containsAll` (including distinct-element
  matching and order independence), `notContainsMatch`, `every`, `minLength`, `maxLength`,
  composed matchers, unified `items[0]` / `items.0` path lookup, `expect.metadata` assertions
  on success and failure, and `expect.warnings`, `expect.alternatives`, `expect.sources`, and
  `expect.error.details`;
- `invalidMatchers`: expectations that MUST raise `InvalidExpectationError` (including malformed
  `expect.metadata`, `warnings`, `alternatives`, `sources`, and `error.details`);
- `stepContext`: multi-step scenarios exercising shorthand and full `actor`, string and object
  `scope`, isolation across steps (no leakage), step references in `scope`/`actor`, and `follow`
  recovery inheritance;
- `stepMeta`: multi-step scenarios exercising step `meta` forwarding and `context.idempotencyKey`,
  isolation across steps, step references in `meta`, `expect`, `follow.expect`, and `follow.retry`,
  `expect.metadata` on success and failure, and `follow` recovery rules (`retry` and `thenRetry`
  repeat `meta`; recovery `call` and `fix-input` omit it);
- `stepReferences`: multi-step scenario exercising hyphenated bracket array indexes, numeric dot
  segments, bare bracket segments, nested array lookups, and array `.length` in step references
  across `input` and `expect`;
- `expectResultFields`: multi-step scenarios exercising `warnings`, `alternatives`, `sources`, and
  `error.details` across step `expect`, `follow.expect`, and `follow.retry` with step references;
- `nullResultFieldRefs`: scenarios where whole-block references on `warnings`, `alternatives`,
  `sources`, or `error.details` resolve to `null` and MUST error validation rather than pass; and
- `invalidSteps`: YAML scenarios with invalid `actor`, `scope`, `meta`, `expect.metadata`,
  `warnings`, `alternatives`, `sources`, or `error.details` (including inside `follow.expect` and
  `follow.retry`) that MUST fail parsing.
