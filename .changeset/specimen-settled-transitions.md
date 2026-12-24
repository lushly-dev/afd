---
"@lushly-dev/specimen": patch
---

`specimen page-check`, and any run with `test.settledAccessibility`, now waits up to a second for transitions and animations to end before it looks at a page. Before, a component still fading to its colours inside its shadow root was reported with a contrast fault it did not have, and its picture showed it half faded. An animation with longer left, such as a spinner, is not waited for.
