# A workspace landing page and consistent selection feedback

- Date: 2026-12-20
- Area: every other area
- Pull request: merged in #5509

When no app owns main, the chooser reuses the rail's app list and scope rules. The unclaimed
sidebar lists available projects. Once a person enters a project, its name heads the
sidebar with New document, Recent, the types that project allows and Trash. This tree
stays in place from project home through the editor tabs. The plus after the apps opens
the builder. The account circle above Settings offers sign-in and account actions.
Account and invitation gates still take precedence. The project switcher heads the inline
sidebar, with one continuous background. The search icon sits under the Loam mark and the
account menu gives the workspace and sign-in details. The footer keeps the journal and
app actions. Projects and Copilot use registered Violet icons.

When space permits, one group of tabs shares the top row with the project switcher and
pane controls. The tab list scrolls to the active item. Narrow layouts and split editors
keep a separate row. The last review caught overlapping controls at 640px, an empty editor
keeping the top row and a reversed wheel direction in right-to-left text. All three tests
failed before the fixes and passed afterward.

Layout toggles use the selected fill and foreground alone. A separate outline shows keyboard
focus. Navigation entries and tree rows keep a straight inset stroke, and Violet options
keep their checkmarks. The Loam tab icon uses the same drawing as the
title bar. The app catalog admits image, layout, music, shapes, type and
video. The established names still work. Older hosts reject a name they do not recognize.

On 2026-12-20, ran the chrome and console tests, chrome token lint, the web build and budget,
and the web browser tests. The browser run caught a leftover chooser entry on disconnect and
a missing default slot in the empty-state manifest. The fixes release entries and styles on
teardown and document the slot. Coverage includes keyboard movement, the compact drawer,
app scopes, visible selection and forced colors.

In review, the compact Settings shortcut left the drawer open and a late app list could
replace the new session’s apps after reconnect. Tests reproduced both. The drawer now closes
before navigation, Settings marks the current section in the rail, and only the current
read publishes app data. In high contrast, tests compare the mark to the row’s text color.
The Violet API report retains every original declaration, including the quoted field names.

On a disabled layout toggle, the accessible description and native tooltip explain why.
The title bar loads the visual hint when it first needs one. Tests cover focus, tap,
Escape, switching between Projects and Documents, and a title bar mounted by itself.
Registering icons in batches and loading the hint on demand kept first paint within budget.

Specimen's saved side panels also exercise the close button by its accessible name. The
shell names that action “Close sidebar” even when the heading is a project name. Outside
the shell a panel headed “Details” still offers “Close details”.

The full browser run found a project name left in the sidebar on local sign-out. Local
authentication can leave the actor flags unchanged. The project and document lists now
clear on sign-in and sign-out too. Closing a focused pane by keyboard restores focus to
its toggle. The hint for an unavailable panel stays above an inspector overlay. The
account test watches the rail button on each frame of a change of person. All 144 cases
in the eight affected browser suites passed. The focused review found no further issues.

The Firefox forced-colors scan now finds zero violations around the view. Removed the
expected contrast failure for the old text button. The test checks the pressed sidebar
button by name, verifies the icon is visible and requires clean scans inside and outside
the frame. The focused case passed in Firefox and Chromium.
