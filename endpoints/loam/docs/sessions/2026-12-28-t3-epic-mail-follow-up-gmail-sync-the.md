# Mail and trust after an uncertain send

- Date: 2026-12-28
- Area: phase 5, bus, copilot and mounted servers
- In progress on `t3/epic-mail-follow-up-gmail-sync-the` for [#6091](https://github.com/lushly-dev/afd/issues/6091).

Only the person can say whether a message went. The plugin and hand entry now explicitly
deny agents `mail-outbound-settle`. An existing hand entry needs the same change before trust.

The other app-only commands keep their rules. Trust can open selection, archive, label, mark,
trash, undo, resume, cancel and snooze. Dismissing proposals, suggestions and stories or
withdrawing records removes pending work without approving it. Draft discard and restore,
reply set creation, edits and part previews do not send. Edits include draft answers to
questions. A trusted agent may prepare those answers because the person reviews the resulting
replies before sending. Settlement records a final delivery outcome. Sending part of a reply set and
screening a batch of senders still require confirmation. Message HTML stays off the mount list.

On 2026-12-28 the plugin test first exposed the missing denial. All 997 Mail tests and 26
kernel trusted-app tests passed after the fix. Mail and desktop typechecked. On Windows the
desktop WebDriver test confirmed refusal after trust against the real engine. Two other tests
missed their timing limits during a concurrent build. All 178 passed on a separate run.
