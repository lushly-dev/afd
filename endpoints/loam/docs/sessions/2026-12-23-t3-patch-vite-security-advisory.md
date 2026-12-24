# Load standalone page appearance with the auth client

- Date: 2026-12-23
- Area: phase 3, identity
- Issue: [#5658](https://github.com/lushly-dev/afd/issues/5658) on `t3/patch-vite-security-advisory`

Vite 8.3.7 grew the preload helper. First-paint JavaScript went from 102,329 to 102,354
gzip bytes. The web host now shares one dynamic auth import. Join, recovery, login and
consent still await the saved appearance before mounting, using the helper from that import.

On 2026-12-23, `pnpm -F @lushly-dev/loam-web budget` passed every limit. First paint used
102,120 of 102,330 gzip bytes. The documents chunk used 73,962 of 73,980 minified bytes.

After integrating #5651 at `c07d44b1b`, the same check passed all 55 limits. First paint
went from 102,328 to 102,121 gzip bytes and documents from 73,871 to 73,872 minified bytes.
