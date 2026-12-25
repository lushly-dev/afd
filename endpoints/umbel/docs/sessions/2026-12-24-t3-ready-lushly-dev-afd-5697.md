# Packs and skills that link back to themselves

- Date: 2026-12-24
- Area: the plugin contract, worlds and the component journal
- Branch: `t3/ready-lushly-dev-afd-5697` for [#5697](https://github.com/lushly-dev/afd/issues/5697)

A symlink or junction inside a pack or skill that led back to a directory being read made the walk
recurse until the process overflowed its stack. `DirFiles` now refuses that link, so a pack answers
`PACK_INVALID` and a skill `SKILL_INVALID`, and an override that gains one while Umbel runs refuses
only the calls that read it. Links that do not loop are followed as before. The tests are in
`tests/it/plugin_directory_loop.rs` and `tests/it/packs.rs`.
