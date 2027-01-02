# @lushly-dev/violet-runtime

## 0.3.0-preview.11

### Patch Changes

- [#6688](https://github.com/lushly-dev/afd/pull/6688) [`d84b17a`](https://github.com/lushly-dev/afd/commit/d84b17ace4fbc17973b2b250dcf8b39a06bb61f3) Thanks [@Falkicon](https://github.com/Falkicon)! - Keep the page and saved theme in sync when you apply a theme while another theme is switching.

## 0.3.0-preview.10

### Patch Changes

- [#6658](https://github.com/lushly-dev/afd/pull/6658) [`cc7b64b`](https://github.com/lushly-dev/afd/commit/cc7b64b168ea616cd446aae69facf591fe9622c9) Thanks [@Falkicon](https://github.com/Falkicon)! - Keep an in-progress theme switch active when the runtime refuses a later request. Choosing the saved theme again now restores it if the page shows another theme.

- [#6596](https://github.com/lushly-dev/afd/pull/6596) [`d5a14ee`](https://github.com/lushly-dev/afd/commit/d5a14ee4fe12c92aacf182e83177b00ea8085ebe) Thanks [@Falkicon](https://github.com/Falkicon)! - Preloaded token sources now keep layered shadows, font lists and other flat arrays readable alongside scalar tokens. Inline styles and adopted stylesheets skip array values with a warning naming the token ([#6540](https://github.com/lushly-dev/afd/issues/6540)).

- [#6548](https://github.com/lushly-dev/afd/pull/6548) [`21593c5`](https://github.com/lushly-dev/afd/commit/21593c52f3fa88329f5f33151b517f93a3f4d013) Thanks [@Falkicon](https://github.com/Falkicon)! - Toggling twice during a theme transition returns to the original theme.
  Following the system theme now applies a saved preference even when the page loaded a different theme.
  Reloading tokens removes obsolete inline properties and restores any prior page values.

## 0.3.0-preview.9

No changes in this release.

## 0.3.0-preview.8

### Minor Changes

- [#3811](https://github.com/lushly-dev/afd/pull/3811) [`46bcd57`](https://github.com/lushly-dev/afd/commit/46bcd57d9905869578293d3924d439daceba5567) Thanks [@Falkicon](https://github.com/Falkicon)! - Add HTTP ETag and `If-None-Match` conditional revalidation to `@lushly-dev/violet-runtime` (`CacheEntry.etag`, `TokenCache.set(..., etag?)`, revalidation on `load`, `switchNode`, and `preload`, and `Cache-Control: no-store` handling). Cached entries that carry an ETag now revalidate via `If-None-Match` on `load`, `switchNode`, and `preload` even within `cacheTtl` so live theme switchers detect server updates immediately, and propagate network/HTTP errors on revalidation rather than silently returning stale tokens during an outage; servers that return no ETag keep the existing TTL-only cache behavior. Also document `If-None-Match` and `304 Not Modified` on `GET /api/v1/nodes/{id}/tokens` in `buildOpenApiSpec()`, and export the webhook signing, URL policy, and dispatcher utilities from `@lushly-dev/violet-afd` ([#3718](https://github.com/lushly-dev/afd/issues/3718), [#3719](https://github.com/lushly-dev/afd/issues/3719)).

- [#3944](https://github.com/lushly-dev/afd/pull/3944) [`5f640b0`](https://github.com/lushly-dev/afd/commit/5f640b09da13b4afee490fc132b209ca366f505f) Thanks [@Falkicon](https://github.com/Falkicon)! - A key for a page's theme switcher (Hosted Violet phase B3, [#3631](https://github.com/lushly-dev/afd/issues/3631)):

  - **`theme:read`:** a new scope that `tokens:read`, `read` and `*` cover. It reaches one read, `tokens.resolve` without lineage, and a caller that holds it without `tokens:read` gets each token's `id`, `value`, `resolvedValue` and `finalValue`, with `resolvedAt` set to the node asked for: no `ancestryChain`, metadata, owner, reason, lineage or source name, and no token whose reference does not resolve there (its value names the token it points at, which a copy can bring from another branch). A loop it meets suggests telling the theme's maintainer, not commands it cannot run. `includeLineage` needs `tokens:read`, checked before the node is looked up. `tokens.resolve`'s output schema now marks `ancestryChain` and each token's `metadata` optional.
  - **`violet-key-create`:** a page's key has `theme:read` alone, a `node` and at least one origin, or it is refused with `VALIDATION_ERROR` and a suggestion; no other key may list origins. An origin is taken only as a browser sends it (https, or http on `localhost`, `127.0.0.1` or `[::1]`; no wildcard, `null`, path, default port or upper case). The `BINDING_NOT_ENFORCED` warning is gone, since the service enforces origins, and a page's key is warned `PAGE_KEY`: every visitor can read it, and the origin check is not authentication; its reasoning says to put it in the page, not in a secret store. `apikeys.create` refuses `theme:read`, and the seed check warns `PAGE_KEY_INCOMPLETE` for a page's key the service would refuse.
  - **`violet-runtime`:** a `429 Too Many Requests` for a node the runtime holds in its cache is answered with the cached copy (a `cache:hit` event with `limited: true`), and the next load asks again; with nothing cached it still fails. A runtime with an `apiKey` keys its cache entries by a fingerprint of that key (FNV-1a, not the key), so two keys in one page's storage never read each other's copies; what an earlier version cached under a key is not read, so the first load after the upgrade fetches afresh.
  - **`violet-core`:** the OpenAPI description of `GET /api/v1/nodes/{id}/tokens` names `theme:read` and `ORIGIN_NOT_ALLOWED`.

## 0.3.0-preview.7

### Minor Changes

- [#2449](https://github.com/lushly-dev/afd/pull/2449) [`6ef7e7d`](https://github.com/lushly-dev/afd/commit/6ef7e7d9cc3747e909421c19ad988250be6a16b4) Thanks [@Falkicon](https://github.com/Falkicon)! - One rule names a Violet token's custom property everywhere ([#1786](https://github.com/lushly-dev/afd/issues/1786)): `tokenCustomProperty(id, prefix?)` and `VIOLET_CSS_PREFIX` (`'violet'`), exported from `@lushly-dev/violet-runtime` and from a new import-free subpath, `@lushly-dev/violet-runtime/property`. The runtime's inline writes and `adopt()` sheet name properties with it, as before (`cssPrefix` still defaults to empty); pass `cssPrefix: VIOLET_CSS_PREFIX` to theme `@lushly-dev/violet-elements`, whose token interface version 4 reads `--violet-<id>`. `@lushly-dev/violet-core`'s CSS exporter now names its properties with the same function and so depends on `@lushly-dev/violet-runtime`; its output is unchanged, and `prefix: 'violet'` writes the names violet-elements reads.

## 0.3.0-preview.6

### Minor Changes

- [#2358](https://github.com/lushly-dev/afd/pull/2358) [`b79c7e3`](https://github.com/lushly-dev/afd/commit/b79c7e308bfe7e2ad19836a884f9ceb8734a2a85) Thanks [@Falkicon](https://github.com/Falkicon)! - `VioletRuntime.adopt(target?, { preset? })` adopts one constructed stylesheet holding the loaded tokens into a document or shadow root, with `@lushly-dev/violet-elements`' theme selectors (`:root` and `[data-violet-theme-root]`, narrowed to `[data-violet-theme="<preset>"]` when a preset is given), and rewrites it on every `load()` and `switchNode()` ([#1786](https://github.com/lushly-dev/afd/issues/1786)). It writes no inline style, so a page whose Content Security Policy forbids inline styles needs no exception; `unadopt(target?)` removes it. Once `adopt()` is called, `autoApply` no longer writes inline properties and those it already wrote are removed; `removeFromDocument()` now undoes only the inline properties this runtime wrote that still hold its value, restoring the value the page had before the first write; a property the page changed since is left as it is. `adopt()` throws a `TypeError` for a target that is neither a document nor a shadow root, and for a document with no window (one from `createHTMLDocument` or `DOMParser`, or a removed iframe's); a refused call changes nothing. A sheet that can no longer be rewritten is reported with `console.error` and dropped, and the others are still rewritten.

  Adopted sheets come after a document's or shadow root's own `<style>` and `<link>` sheets, and `adopt()` appends after the sheets already adopted there: a page's own adopted override sheet must be adopted after it, or use more specific selectors, and in a shadow root a host's `<style>` that overrides a token on a `[data-violet-theme-root]` child with equal specificity loses to it. A token set on `body` is overridden again inside a descendant `[data-violet-theme-root]`. The returned sheet belongs to the runtime: each load and switch rewrites it, so an edit made to it lasts until then, and a repeated `adopt()` does not undo it.

  `applyToDocument()`, `removeFromDocument()` and the `autoApply` option are deprecated in favour of `adopt()` and will be removed in a later release; `autoApply` still defaults to `true` until then.

## 0.3.0-preview.5

No changes in this release.

## 0.3.0-preview.4

No changes in this release.

## 0.3.0-preview.3

No changes in this release.

## 0.3.0-preview.2

No changes in this release.

## 0.3.0-preview.1

No changes in this release.

## 0.3.0-preview.0

### Minor Changes

- [#627](https://github.com/lushly-dev/afd/pull/627) [`6598666`](https://github.com/lushly-dev/afd/commit/6598666b58ec82a6226468ddd9db967fb85cd29b) Thanks [@Falkicon](https://github.com/Falkicon)! - `VioletRuntime` applies a preloaded source with no token server: pass `source: { tokens }` in place of `apiUrl`, and `load()` applies those tokens without a request or the cache. `switchNode(nodeId, source)` takes the new node's tokens, and a `ThemeManager` theme may carry its own `source`, which the manager passes on. A token needs only `id` and `value`; `resolvedAt` defaults to the node. A source with `apiUrl` or `apiKey`, a malformed source, and a source given to an HTTP runtime are refused. `VioletConfig` is now the union of the new `VioletHttpConfig` and `VioletSourceConfig` types, so an interface that extended it extends `VioletHttpConfig` instead.

  `ThemeManager.useSystemPreference(light, dark, highContrast)` takes an optional high-contrast theme, chosen whenever `(prefers-contrast: more)` or `(forced-colors: active)` matches, and follows changes to every query until unsubscribed.

- [#488](https://github.com/lushly-dev/afd/pull/488) [`0a35249`](https://github.com/lushly-dev/afd/commit/0a352499b6f7417ab6a9a0a9493686b49a013776) Thanks [@Falkicon](https://github.com/Falkicon)! - First release from the AFD monorepo, with Violet split into foundations, an integration and endpoints. `@lushly-dev/violet-core` is now the native token engine and no longer contains AFD commands; they moved to the new `@lushly-dev/violet-afd`, which depends on `@lushly-dev/afd-core` 2.x. The CLI and server depend on `@lushly-dev/violet-afd`. Command, registry and `CommandResult` users add `@lushly-dev/violet-afd` and import from it instead of `@lushly-dev/violet-core`, keeping the same subpath. Its re-exported `isSuccess` and `isFailure` follow afd-core 2.x and check `success` alone. `violet --version`, the server version `violet mcp start` reports, the MCP server's default version and `system.doctor`'s `packageVersion` now report the installed package version instead of `0.1.0`. See docs/features/complete/platform-monorepo/violet-transition.md.

## 0.2.0

### Minor Changes

- [#106](https://github.com/lushly-dev/violet/pull/106) [`6c6cf14`](https://github.com/lushly-dev/violet/commit/6c6cf1420247f0b058535bfb4bae745a0050ef27) Thanks [@Falkicon](https://github.com/Falkicon)! - `VioletRuntime` no longer defaults `apiUrl` to the `api.violet.design` placeholder, which is not a Violet deployment. Passing `apiKey` without `apiUrl` now throws, so a key is only ever sent to a URL you chose. Without a key, `apiUrl` defaults to the page's own origin.

### Patch Changes

- [#64](https://github.com/lushly-dev/violet/pull/64) [`ee58bfa`](https://github.com/lushly-dev/violet/commit/ee58bfa5d22dac99ed8f7f2284d81f81a840ca02) Thanks [@Falkicon](https://github.com/Falkicon)! - Relicense under MIT and publish publicly to npm. Each package now ships a README and full npm metadata (repository, homepage, bugs, keywords, engines).
