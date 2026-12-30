# Mounted plugins list pack files in byte order

- Date: 2026-12-30
- Area: the plugin contract, worlds and the component journal
- Pull request: on `t3/ready-lushly-dev-afd-6521` ([#6521](https://github.com/lushly-dev/afd/issues/6521))

Mounted plugins now see the same first file as the host and test kit even when a plugin declares
its assets out of order. The mounted pack-path test failed on `c44cb3834` with `z.txt` first
and passed with `data/file.txt` first in the SDK's all-features suite on 2026-12-30.
