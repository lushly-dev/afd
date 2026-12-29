# Ada's Review button keeps the focus as the team list is drawn again (#6409)

- Date: 2026-12-29
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-6409`, closes [#6409](https://github.com/lushly-dev/afd/issues/6409)

**The test.** When an approval is refused as out of date, the Team view goes back to its list and focuses the version's
Review button. The settle that follows draws the list again, which replaces that button and focuses the new one in the
same task. The D266 test asked for the button with `locator.evaluate`, which finds the element in one round trip and
runs in a second. When the redraw fell between the two, it asked the replaced button, which has no focus. It now counts
`#team-review-…:focus`, one round trip.

**The page.** Review found one way a person does lose the focus there. Each redraw reads the person with `account-get`,
a request to the identity provider, and the view took a failed read for "not an owner": Review and Revoke went, with the
focus. The view now keeps what it last read of the person when a read fails. When the person or their membership changes,
it puts a new view in its place.

Verified on 2026-12-29:

- The cause, with scratch copies of the test that held the redraw's `account-get` answer and let it go from a patched
  `ElementHandle.evaluate`, so after the button was found and before it was asked. The old check failed 21 of 21 with
  CI's message, while the button then on the page had the focus. The new check passed 20 of 20, asked before and after
  the redraw.
- The final test passed 20 of 20 with the account reads held 0 to 95 ms.
- With `#toList`'s `focus()` call taken out of the view, the new check fails.
- The account case failed 3 of 3 before the page's fix, and the change of person failed before the new view.
- The `stage-team` chunk is 9,175 of 9,200 bytes, and no ceiling was raised.

No retry was added and no time limit raised. Other Loam browser tests use the same two-step check
(`git grep "matches(':focus')" -- endpoints/loam/packages/web/test`). None was checked for a redraw at that moment, and
none is changed here.
