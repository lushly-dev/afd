# @lushly-dev/afd-adapters

## 3.4.0

### Minor Changes

- [#5975](https://github.com/lushly-dev/afd/pull/5975) [`68e2374`](https://github.com/lushly-dev/afd/commit/68e23748c0f5d9026ed443d66a876b8a91dc8f9d) Thanks [@Falkicon](https://github.com/Falkicon)! - Render a result's `sources` and `alternatives` in `WebAdapter.renderCommandResult` after the reasoning section (supporting both `CommandResultInput` and AFD core's `Source` / `Alternative` wire shapes), escaping all values and linking only `http` and `https` source URLs. Added `RenderOptions.links` (default `true`) so callers rendering untrusted results under a no-link policy can keep URLs as escaped text ([#5944](https://github.com/lushly-dev/afd/issues/5944)).

### Patch Changes

- [#5910](https://github.com/lushly-dev/afd/pull/5910) [`76e6922`](https://github.com/lushly-dev/afd/commit/76e692296e9c29e895b02e6aaf3e9fe90bb94677) Thanks [@Falkicon](https://github.com/Falkicon)! - Show a result's `reasoning` in `WebAdapter.renderCommandResult` when the result states no `confidence`. It was left out ([#5763](https://github.com/lushly-dev/afd/issues/5763)).

- [#6227](https://github.com/lushly-dev/afd/pull/6227) [`04f02eb`](https://github.com/lushly-dev/afd/commit/04f02eb389509b678817143fd617e0f495b54893) Thanks [@Falkicon](https://github.com/Falkicon)! - Guard the `STATUS_COLORS` lookup in `styledSpan` inline mode with `Object.hasOwn` so prototype keys such as `toString`, `constructor`, and `__proto__` fall back to `inherit` instead of rendering inherited properties as CSS color values ([#6217](https://github.com/lushly-dev/afd/issues/6217)).

## 3.3.0

### Patch Changes

- [#5245](https://github.com/lushly-dev/afd/pull/5245) [`ff72e1e`](https://github.com/lushly-dev/afd/commit/ff72e1ec57644bf96f6859bc9d2a6b6b75b05d02) Thanks [@Falkicon](https://github.com/Falkicon)! - Omit JavaScript and declaration maps that pointed to TypeScript sources missing from the npm packages. JavaScript, type declarations and public entry points stay the same.

## 3.2.0

No changes in this release.

## 3.1.1

No changes in this release.

## 3.1.0

No changes in this release.

## 3.0.0

### Patch Changes

- Updated dependencies [[`4add1fc`](https://github.com/lushly-dev/afd/commit/4add1fcdc3dacfd490161fd88abb4be31d5a8daa), [`3f13a98`](https://github.com/lushly-dev/afd/commit/3f13a984e9857444a3ebb1bd5f58299d14050924), [`e179b98`](https://github.com/lushly-dev/afd/commit/e179b98aff85f0ee7d17e55cdc4fca6cb13d85bc), [`b96288b`](https://github.com/lushly-dev/afd/commit/b96288b7e861937029f14f295c6c1484e51ee0e7), [`7f994c7`](https://github.com/lushly-dev/afd/commit/7f994c7e4e32c94a210e90669e59824cac0b4221), [`3917a96`](https://github.com/lushly-dev/afd/commit/3917a966cff1cdef93dde68b9cef3ace0d676c19), [`0dc9bde`](https://github.com/lushly-dev/afd/commit/0dc9bde2e8da5670ce24b5b8f87d00a5a636f68f), [`67f32e8`](https://github.com/lushly-dev/afd/commit/67f32e875872c6da44205e6170bc5dd2d392a609), [`5c9ebec`](https://github.com/lushly-dev/afd/commit/5c9ebec174e8cad39e15ef4f1d99e966bbca38a8)]:
  - @lushly-dev/afd-core@3.0.0

## 2.5.0

No changes in this release.

## 2.4.0

No changes in this release.

## 2.3.0

### Minor Changes

- [#680](https://github.com/lushly-dev/afd/pull/680) [`e0d4cb6`](https://github.com/lushly-dev/afd/commit/e0d4cb683ae41c056ac2a39194b0483a88a0feb3) Thanks [@Falkicon](https://github.com/Falkicon)! - Add `RenderOptions.styling`, `'inline'` by default, so existing callers render exactly as before. With `styling: 'classes'` the adapters write `class="afd-status-<type>"` and `afd-bold` instead of a `style` attribute, which a Content-Security-Policy of `style-src 'self'` refuses, and `css/afd-theme.css` defines those classes. Every `WebAdapter` render method now takes `RenderOptions`, and `styledSpan` takes the value as a fourth argument. A render method passed directly as an array callback, such as `messages.map(WebAdapter.renderError)`, still renders the same but no longer type-checks, since the index is not `RenderOptions`: write `messages.map((m) => WebAdapter.renderError(m))`.

## 2.2.1

## 2.2.0

## 2.1.0

### Patch Changes

- [#324](https://github.com/lushly-dev/afd/pull/324) [`8abba60`](https://github.com/lushly-dev/afd/commit/8abba6092afc5cff4114988c32f5d92dbc9d2d4c) Thanks [@Falkicon](https://github.com/Falkicon)! - Internal peer dependencies now publish as caret ranges. `@lushly-dev/afd-auth` peers on `@lushly-dev/afd-server` `^X.Y.Z` and `@lushly-dev/afd-view-state` peers on `@lushly-dev/local-db` `^X.Y.Z`, where each previously required that exact version. `@lushly-dev/afd-adapters` peers on `@lushly-dev/afd-core` `^X.Y.Z` instead of `>=2.0.0`, so a future major of afd-core is no longer accepted without a matching adapters release.

## 2.0.0

### Patch Changes

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - Close two HTML-injection gaps in `escapeHtml()` and stop confidence bars from throwing.

  - **`escapeHtml()` escapes every value**: it converts the value with `String(value)` and then escapes it. A non-string (an object with a `toString()`, an `Error`, an array) used to be returned unescaped.
  - **`escapeHtml()` escapes `'` as `&[#39](https://github.com/lushly-dev/afd/issues/39);`**, so its output is safe in single-quoted attribute values too.
  - `WebAdapter.renderConfidence()` (and `renderCommandResult()`) clamp a confidence outside `[0, 1]` and render a non-finite one as 0% instead of throwing `RangeError`.
  - The package `lint` script now also checks `tests/` and `vitest.config.ts`.

- Updated dependencies [[`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`77a829c`](https://github.com/lushly-dev/afd/commit/77a829c531edf4ba352bd570da8ea12bed0cb92b), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f943a5c`](https://github.com/lushly-dev/afd/commit/f943a5c55edfe16cc5b5e66ef1ec4948cd8cbdcc), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1)]:
  - @lushly-dev/afd-core@2.0.0

## 1.0.0

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-core@1.0.0

## 1.0.0

### Minor Changes

- ### Breaking Changes
  - **Node.js 22+ required** — dropped Node 20 support, CI tests on 22.x and 24.x
  - **Zod 4** — upgraded from Zod 3. `zod-to-json-schema` replaced with built-in `z.toJSONSchema()`. `ZodEffects` replaced by `ZodPipe` for transforms. Schema introspection uses `.unwrap()`/`.removeDefault()` instead of `._def.innerType`.
  - **eventsource 4** — named import (`{ EventSource }` instead of default), custom `fetch` option for headers instead of `EventSourceInitDict`. `@types/eventsource` removed (types now bundled).

  ### Other Updates
  - TypeScript target bumped to ES2024
  - All dependencies updated to latest: commander 14, conf 15, glob 13, ora 9, jsdom 28, dotenv 17, vite 8, commitlint 20
  - Replaced custom `scripts/release.mjs` with `@changesets/cli` for versioning and changelogs
  - Removed redundant eslint from React example (biome covers React hooks rules)
  - Refactored `direct.ts` — extracted `unknown-tool.ts` and `direct-validation.ts`
  - Refactored `executor.ts` — extracted `validator.ts`
  - CI now runs `pnpm check` (lefthook quality gate) to prevent local/CI desync

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-core@1.0.0
