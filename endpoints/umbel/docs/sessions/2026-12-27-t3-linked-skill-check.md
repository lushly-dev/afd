# One rule for a link in a plugin's skill folder

- Date: 2026-12-27
- Area: the plugin contract, worlds and the component journal
- Branch: `t3/ready-lushly-dev-afd-6040`

`plugin-check` and the doctor read a plugin's skill from the skill's folder, so they refused a
link to another folder of the plugin, which loading accepts (#6040). All three now read it
through `read_skill` from the plugin's root (`plugin-check` and the doctor reach it through
`check_skill_files`), using the shared `files.rs` listing and path rules from #6022 under the
#5874 read limits; the doctor also validates each directory-backed instance of the same plugin id.
`plugin-check`'s `boot` leaves links out of its copy, so it now copies the listed files of a skill
whose folder is itself a link, held to the copy limits. A link that leaves the plugin is still
`SKILL_INVALID` in all three, or `PLUGIN_MANIFEST_INVALID` when the skill folder or its `SKILL.md`
is itself that link; a `SKILL.md` linking elsewhere inside the plugin stays `SKILL_INVALID`
(`has no SKILL.md`). The tests are in `tests/it/plugin_skill_links.rs`.
