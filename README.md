# Loam search with a project-only app

Is it clear why Stationer cannot open and which row the keyboard targets?

Chromium on Linux, using the synthetic Stationer fixture in the connected rail browser test.

1. [Search for Stationer](01-stationer.png) with no project selected. The disabled first result has the focus ring. Its accessible text includes the reason.
2. [Press Enter](02-enter.png). Search stays open. The setting below stays closed.
3. [Tab into the results, press Enter and return with Shift+Tab](03-tab-return.png). The field still points to Stationer.
4. [Use Arrow Down](04-arrow-down.png). Only deliberate navigation highlights the next enabled result.
5. [Choose a project and search again](05-open.png). Enter now opens Stationer.

The test checks the accessible name and active descendant in Chromium. A live screen reader was not used.
