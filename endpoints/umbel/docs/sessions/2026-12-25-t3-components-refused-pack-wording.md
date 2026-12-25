# The message for a component pack the host refuses

- Date: 2026-12-25
- Area: the components plugin
- Branch: `t3/components-refused-pack-wording` for [#5697](https://github.com/lushly-dev/afd/issues/5697)

When the host refuses the components plugin's pack on a call, the answer said the space's override was
at fault. The pack can also be the plugin's own, so the message now names the component pack serving
the space, and the suggestion says where an override is and that removing it serves the plugin's
default. The code, `details` and retry answer are unchanged. The test is in
`plugins/components/tests/it/refusal.rs`.
