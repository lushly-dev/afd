# Unavailable Loam part toggles

Chromium with synthetic Tally and Hello, 2026-12-20. Each image shows the top of the shell.

- Light, dark and high-contrast images show keyboard focus on Sidebar in both densities.
- tap.png shows the same explanation after a simulated touch with the pointer off the toggle.
- hello.png shows the available Sidebar after switching to Hello.
- overlay-before.png shows the review finding at 860px. The inspector obscured the explanation.
- overlay-after.png shows the corrected Panel explanation above the inspector, clear of its close control.

Tab moves on to Panel. Escape dismisses the explanation without moving focus.
The layout test also checks the disabled action produces no layout write and that Hello's toggle works.
No physical device or screen-reader speech was tested.
