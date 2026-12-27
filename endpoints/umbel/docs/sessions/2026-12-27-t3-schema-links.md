# Linked schemas in the plugin check

- Date: 2026-12-27
- Area: the plugin contract, worlds and the component journal
- Branch: `t3/ready-lushly-dev-afd-6041`

For #6041 the trial host uses the same list of schema files as the plugin artifact
digest. The copy includes command inputs and returns, pipeline inputs and configuration
even through a link inside the plugin. A schema whose declared path would add
an unlisted file to a pack or skill gets a separate path in the temporary manifest. The existing copy
limits apply. The copy contains regular files.

The Linux regression in `tests/it/plugin_skill_links.rs` reproduced a successful load
followed by a missing configuration schema at boot. It also checks that an external
schema stops the check before boot. A second regression reproduced a pack listing
change at boot. Both cases passed after the fix on Linux and use junctions on Windows.
