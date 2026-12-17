# Read section exports off the module and lower the URL chunk's ceiling

- Date: 2026-12-17
- Area: phase 7, builder
- Pull request: [#5371](https://github.com/lushly-dev/afd/pull/5371) (Refs [#4668](https://github.com/lushly-dev/afd/issues/4668))

`url-sync.ts` loads seven section chunks. Each `then` destructured its one export. Vite wraps a destructured dynamic import in a longer preload: an `async` arrow that awaits the import and rebuilds an object. Six imports now read the export off the module (`m.syncSection(shell)`), which gives the plain preload form.

In that form, Vite places the `then` inside the preload call. The five `syncChunk` imports catch failures outside `load()`, so their handlers still see every failure. The documents import is held in a constant before its `then`, which keeps its two-handler `then` outside the preload. The editor import stays destructured. Holding it apart as well made the editor chunk keep more exports, 123 more bytes. The calls and the chunks loaded are unchanged. So is the failure handlers' reach while nothing cancels Vite's `vite:preloadError` event, which an error from one of the five sync calls now also raises. Nothing in Loam listens for it, and the comment in `url-sync.ts` says so.

On Node 26.13.1, `pnpm -F @lushly-dev/loam-web budget --json` measured `urlMinified` at 6,864 bytes on `fc587cd70`, the same as on `64efb729e`, and 6,514 after the change. That clears the 6,831 target against the original 6,900. The new ceiling is 6,650 bytes, including 2% rounded up to ten bytes. It was 7,010 under planned headroom.

Of 55 raw rows, 52 stayed identical. First-paint gzip went from 100,312 to 100,311 and Copilot panel gzip from 55,069 to 55,074. A separate comparison matched all 184 assets by name, using size to tell duplicate names apart. Substituting only the equal-length generated file names in the old assets reproduced all 183 files other than `url-sync` byte for byte. The two gzip changes therefore come from new hashed names. All other ceilings and open questions stay on the issue.
