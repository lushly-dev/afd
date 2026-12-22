---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

The CSS export refuses a selector that cannot stand alone as one CSS selector list ([#5556](https://github.com/lushly-dev/afd/issues/5556)). `violet-node-export` with `format: "css"` used to write any `selector` in front of the block as it was, so a mistyped one returned CSS that does not parse. It now answers `VALIDATION_ERROR` naming `selector`, with no CSS, for an empty selector or list item, an unclosed quote, bracket or comment, a brace or `;` outside quotes, a stray combinator, anything after a pseudo-element, a malformed `:not()`, `:has()` or `:nth-child()` argument, a namespace prefix the export does not declare, or `</`, which could close a `<style>` element. Classes, attributes, selector lists, quoted attribute values and functional pseudo-classes export as before. The check reads syntax only: it does not know which pseudo-classes exist.

The REST route `GET /api/v1/export/{nodeId}/css` answers the same with a 400, an empty `?selector=` included, which it used to read as absent. The native `exportTokens` throws a `TokenDomainError` with the same code, message and suggestion.

New: **`UnsafeCssSelectorError`**, which `cssTransformer` throws for such a selector, from `@lushly-dev/violet-core`, its `./css` subpath and `@lushly-dev/violet-afd/css`.
