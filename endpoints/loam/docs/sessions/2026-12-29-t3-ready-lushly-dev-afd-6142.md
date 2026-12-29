# Wait for the embedded note and the signed-out heading

- Date: 2026-12-29
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6142`, Refs [#6142](https://github.com/lushly-dev/afd/issues/6142)

The outer editor can open before its embedded note mounts. P2-D9 now waits for
`notes-embed` and sends the dirty and selection events once. The account can
clear before the heading changes. P3-E15 now waits for “Sign in to acme”.

Delaying embed insertion and the sign-in gate attribute by 750 ms reproduced
both failures in Chromium. Both tests passed with the delays after the change.
With the probes removed, each passed 20 of 20 runs on four CPU cores with one
busy process per core. The Windows restart and automation timing cases remain open.
