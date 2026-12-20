# Explain unavailable part toggles

- Date: 2026-12-20
- Area: every other area
- Branch: `t3/loam-disabled-toggle-reason`

For [#708](https://github.com/lushly-dev/afd/issues/708), the title bar now shows the reason
on focus or tap and links it to the disabled button. Escape dismisses it in place.
The Chromium layout test reproduced the missing explanation with Tab and simulated touch,
then passed with the change. It also checks that switching from Tally to Hello restores the
sidebar toggle. The manual NVDA and VoiceOver passes remain open.

The lane return on 2026-12-20 reproduced a 60-second wait for Tally's hidden rail tooltip.
Opening Tally dismisses that tooltip. The concurrent dismissal test now hovers Hello while
Tally stays open and checks which tooltip appeared. The focused Chromium test passed with
the same timeout and both Escape assertions. This repair changes no runtime behavior.
