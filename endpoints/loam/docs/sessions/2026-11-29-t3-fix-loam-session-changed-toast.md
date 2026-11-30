# Bug sweep: no "not saved" toast for another person's refused save (#3280)

- Date: 2026-11-29
- Area: phase 3, identity
- Pull request: [#3433](https://github.com/lushly-dev/afd/pull/3433), on `t3/fix-loam-session-changed-toast`, for [#3280](https://github.com/lushly-dev/afd/issues/3280)

In `provider` mode, a save refused because its person had signed out (`SESSION_CHANGED`) raised the
editor's `danger` "not saved" toast to whoever was signed in next. The editor controller's
`#notSaved` (in `chrome/src/editor/editor.ts`) now waits out a person read and toasts only to the
frame's own person. It serves both `#save` and the close prompt's Save, and it keys on whose frame
it is, since a view editor's refusal reaches the chrome as a channel error with no string code.
The owner chose no toast at all over a neutral one, in the session's thread on 2026-11-29, recorded
on [#3280](https://github.com/lushly-dev/afd/issues/3280#issuecomment-7272119455).

Verified on 2026-11-29. The notes case in `provider-marks.test.ts` was watched failing without the
fix. The sheet-view assertion was proven `failed-as-expected` by `findings.mjs prove` on the first,
code-keyed version, which review rejected. With the fix, the file passes 10 of 10, and Loam's gates
passed in CI and the merge queue.

What is left: a save refused before the page hears the change of person still toasts. That window
lies inside one auth command and was declined in review as narrow. The sweep's other issue,
[#3374](https://github.com/lushly-dev/afd/issues/3374) (Loam OS relay), got a proposed approach. The
owner agreed to it in the same thread on 2026-11-29, recorded on
[#3374](https://github.com/lushly-dev/afd/issues/3374#issuecomment-7272119856). The session on
`t3/loam-bug-sweep` claimed it on 2026-11-29 and refined the approach.
