---
"@lushly-dev/afd-testing": minor
---

`validateCommandSurface` and its types (`SurfaceCommand`, `SurfaceFinding`, `SurfaceRule`, `SurfaceValidationOptions`, `SurfaceValidationResult`, `SurfaceValidationSummary`) are now on the browser-safe `@lushly-dev/afd-testing/browser` entry, the same bindings as the root's, so a page, worker or webview can check a command surface with no Node.js built-in in its module graph. Loam's shell checks an app it builds with it (`app-check`, [#4458](https://github.com/lushly-dev/afd/issues/4458)).
