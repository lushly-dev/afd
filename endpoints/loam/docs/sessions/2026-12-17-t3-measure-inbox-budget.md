# Reuse confirmation details while rendering each inbox notice

- Date: 2026-12-17
- Area: phase 7, builder
- Branch: `t3/measure-inbox-budget` (Refs [#4668](https://github.com/lushly-dev/afd/issues/4668))

The inbox now checks once per notice whether an answer is pending and which parts of the confirmation were cut. The input, preview and button use the same result. Confirm stays hidden until the person sees the full input and preview.

On Node 26.14.0, `pnpm -F @lushly-dev/loam-web budget --json` measured 13,276 bytes on `09b27a02a` and 13,135 after rebuilding chrome. That beats the 13,266 target against the original 13,400. Adding 2% and rounding up to ten bytes lowers the ceiling from 13,550 to 13,400.

Of 55 rows, 52 measured the same. First-paint gzip rose from 100,311 to 100,316 bytes and Copilot panel gzip from 55,074 to 55,076. Replacing only generated filenames in the original build reproduced all 196 files outside the inbox chunk byte for byte. Both gzip changes come solely from the new hashed filenames. All other ceilings remain unchanged.
