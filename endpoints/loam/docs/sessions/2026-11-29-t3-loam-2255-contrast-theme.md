# The forced-colors title bar under real Windows contrast themes

- Date: 2026-11-29
- Area: every other area
- Pull request: on `t3/loam-2255-contrast-theme`, for [#2255](https://github.com/lushly-dev/afd/issues/2255)

The owner's decision of 2026-11-26 kept E2's Firefox pin (`FORCED_COLORS_AROUND_THE_FRAME` in
`web/test/browser/apps/view.test.ts`) until the title bar's pressed sidebar toggle was checked under a real Windows
contrast theme. With the owner's OK, Hero's system was switched to each Windows 11 contrast theme in turn
(`SystemParametersInfo(SPI_SETHIGHCONTRAST)`; Windows names Aquatic, Desert, Dusk and Night sky "High Contrast Black",
"White", "#1" and "#2"), and then back. A throwaway probe served the built shell with the `hello` view, opened it in
Playwright's Firefox 157, read the toggle's computed colours and ran axe around the frame, as E2 does.

| Theme | Stand-ins, `forcedColors` emulated | System colours, emulated or not |
| --- | --- | --- |
| None (Hero's own) | #ffffff on #3399ff, `color-contrast` | emulated: #ffffff on #0078d4 (4.53:1), none; not: no forced colours |
| Aquatic | #ffffff on #3399ff, `color-contrast` | #263b50 on #8ee3f0 (7.89:1), none |
| Desert | #ffffff on #3399ff, `color-contrast` | #fff5e3 on #903909 (7.00:1), none |
| Dusk | #ffffff on #3399ff, `color-contrast` | #212d3b on #a1bfde (7.33:1), none |
| Night sky | #ffffff on #3399ff, `color-contrast` | #2b2b2b on #d6b4fd (7.96:1), none |

System colours means `ui.use_standins_for_native_colors: false`, which Playwright otherwise sets. Under a contrast
theme Firefox then turned forced colours on with no emulation, and the colours matched 2026-11-28's emulation through
`ui.*` prefs. So the failure is Playwright's stand-in palette, not the toggle's styles, which stay. The pin stays too,
as the record of the stand-ins, with its comment and the phase 1 specification's 9.7 updated. Playwright's headless
Chromium did not follow the system theme (no forced colours without emulation), so it was not compared here. #2255 is
closed by this pull request; Linux WebKit's same finding is #2254's.
