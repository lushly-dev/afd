# Keep the whole call when loading a console form

- Date: 2026-12-30
- Area: phase 5, bus, copilot and mounted servers
- Pull request: from `t3/ready-lushly-dev-afd-6515`

For [#6515](https://github.com/lushly-dev/afd/issues/6515), the console reads each candidate back before
choosing it. A shape that loses the sheet name or adds an unchecked box no longer wins. If a runnable
form would change the input beyond schema defaults, the console keeps the JSON available for editing.
Unfinished calls still open on the fields that need attention.

On 2026-12-30 the console's `form-load.test.ts` reproduced both losses and passed after the change,
including the calls nested inside another object and both orders of the choices.
