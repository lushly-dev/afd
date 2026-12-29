# Mail sends from a Gmail account

- Date: 2026-12-29
- Area: Mail's engine
- Pull request: [#6507](https://github.com/lushly-dev/afd/pull/6507), for [#6081](https://github.com/lushly-dev/afd/issues/6081)

A Gmail account in Mail can send: a draft, a reply set, and the mail form of unsubscribe. Each goes
through Gmail's API with the approval, the recipient rule and the record of an iCloud send. Loam and
the app are unchanged.

- **No new permission.** The issue expected `gmail.send` beside `gmail.modify`. Google's reference
  for `messages.send` lists `gmail.modify` among the scopes that may send, so an account signed in
  since step D2 sends as it is. One with `gmail.readonly` alone still syncs, and a send from it says
  how to sign in again.
- **Once at most.** A send whose answer is lost, or answered with a server error, is recorded as
  unknown and never asked again. One that Gmail refuses leaves the draft open.
- **The program itself is tested**, not only an engine a test puts together: a test starts the built
  `loam-mail serve` against the scripted Gmail API and sends as Loam does.

Three models reviewed it. Their main finds, all fixed: a reply lost its thread when the mail it
answers was trashed and put back since the last sync, and a Gmail that stops answering met the
call's own 60 seconds, which says "try again" where the outcome is not known.

Left, on the owner's account: a first send, to themselves; then one to a second address of theirs
with a third in `Bcc`, read at the second, since Google does not say whether the other recipients'
copies leave `Bcc` out.
