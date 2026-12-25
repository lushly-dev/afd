# Bounds on reading a pack or skill folder

- Date: 2026-12-25
- Area: the plugin contract, worlds and the component journal
- Branch: `t3/bound-pack-folder-reads`

Reading a pack or skill folder now holds to its limits as it goes: files, folders, bytes and a depth
of 32 folders, all counted through links. The walk is a loop, so its stack does not grow with depth,
and reads after the listing hold to the same byte limit. Refusals name paths relative to the folder.
The file and byte limits themselves are unchanged. The largest pack Umbel ships has 9 files in 5
folders, 3 deep. The packs guide named the override folder by instance; it is the plugin id.
`DirFiles::tree`, which nothing called, is removed. The tests are in
`tests/it/plugin_directory_loop.rs`.
