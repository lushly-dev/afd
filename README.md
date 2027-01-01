# Keyboard focus in Violet data grid

Does the whole blue ring stay visible beside the scrollbar and above the bottom edge?

Chromium on Linux, synthetic data, 500 × 300 viewport, 15px scrollbars. Tested commit 11e734bca6c905a525b0e91f4a3d106a02002b99. The document direction is set on the page.

| Step | Left to right | Right to left |
| --- | --- | --- |
| Start on Plant | ltr-0.png | rtl-0.png |
| Two horizontal arrows reach Notes | ltr-2.png | rtl-2.png |
| Third arrow reaches Height | ltr-3.png | rtl-3.png |
| Seven Down arrows reach the bottom row | ltr-10.png | rtl-10.png |

Use Right in LTR and Left in RTL. Each step checks the focused cell against all four visible edges. The same walk passed with no scrollbar space reserved. The gateway supports stills only.
