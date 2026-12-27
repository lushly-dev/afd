# Replay builder preview writes

- Date: 2026-12-27
- Area: phase 7, builder
- Branch: `t3/ready-lushly-dev-afd-6111` for [#6111](https://github.com/lushly-dev/afd/issues/6111)

The kernel marks preview calls in journal context. Replay looks up the open preview's commands
for each marked call. Older entries keep their original routing. The kernel preview test wrote
a note in each of two projects and reproduced a divergence at the first write before the fix.
The same test passed after the fix on 2026-12-27.
