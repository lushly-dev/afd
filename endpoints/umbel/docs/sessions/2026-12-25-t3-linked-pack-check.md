# One rule for a link in a plugin's own pack

- Date: 2026-12-25
- Area: the plugin contract, worlds and the component journal
- Branch: `t3/ready-lushly-dev-afd-5852`

`plugin-check` and the doctor read a plugin's own pack from the pack's folder, so they refused a
link to another folder of the plugin, which loading accepts (#5852). All three now check it through
`check_pack_files` from the plugin's root. `plugin-check`'s `boot` leaves links out of its copy, so
it now copies the files a pack lists and its `pack.toml`, for a pack whose folder or `pack.toml` is
itself a link. A link that leaves the plugin is still `PACK_INVALID` in all three, or
`PLUGIN_MANIFEST_INVALID` when the pack folder itself is that link. The tests are in
`tests/it/plugin_pack_links.rs`.
