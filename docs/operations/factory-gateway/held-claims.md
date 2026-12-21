# Claims that stay held after a lost answer

For the gateway operator. It covers three cases left open by
[Recovering a claim GitHub never recorded](../factory-gateway.md#recovering-a-claim-github-never-recorded)
([#5504](https://github.com/lushly-dev/afd/issues/5504)). Read that section first: the commands,
the exact identity and the two calls 90 minutes apart are the same, on the `owner` route only.
Where its **Limits** say that nothing settles a lapsed claim, this note replaces them.

Run `issue-claim-recover` with the identity from `issue-claim-pending`. Its answer says which case
it is. It reads every issue of the claim twice before it decides, writes nothing to GitHub, and a
refusal changes nothing.

| Answer | What GitHub shows | What to do |
|---|---|---|
| `CLAIM_APPLIED`, `leaseEnded: false`, nothing in `missing` or `altered` | The whole claim, still running | Have the original caller repeat its `issue-claim` unchanged, which finishes it. If that still answers `CLAIM_UNCERTAIN`, as it does when the issue was closed since, call again once the lease has ended |
| `state: settling` with `applied` | The whole claim, by the comment on each issue, and its lease is over | Repeat the call after `settlesAt`, once the App has commented on any issue since then |
| `state: lapsed` | The same, settled | Nothing. The issues can be claimed again |
| `CLAIM_APPLIED` with issues in `missing` | Part of a batch: `recorded` has the comment, `missing` does not | Keep every issue held and report it |
| `CLAIM_APPLIED` with issues in `altered` | A comment for this attempt with another holder or lease, with no named author, or more than one | Keep every issue held and report it |
| `CLAIM_APPLIED` that says the feed shows a comment its issue lacks | The two lists disagree | Call again once the issue shows it too |
| `CLAIM_EVIDENCE_DELETED` | A comment by the App, or by an account GitHub does not name, was deleted or edited, or this claim's comments are not the ones its recovery was opened on | Keep every issue held and report it. Calling again cannot clear it |
| `OWNERSHIP_UNCERTAIN` | A read was incomplete, or the two disagree | Call again once GitHub answers both whole |
| `OWNERSHIP_CONFLICT` that says `status:in-progress with no claim behind it` | The label is left over. This happens when the issue was closed and reopened since the claim | Check that nobody works on the issue, have its status corrected, then call again |

`unclear` in a `CLAIM_APPLIED` lists the issues where such a comment was deleted or edited.

Report to the Factory Manager. Never edit `state.json`, post or delete a comment, or name fewer
issues than the claim did: a shorter list is refused with `CLAIM_RECOVERY_MISMATCH`.

## Why each answer is safe

**The claim was recorded and its lease ended.** The end of a lease proves nothing about whether
GitHub stored a comment, so it never counts alone. `lapsed` needs, on every issue, exactly one
comment by the App with this attempt's id, holder and lease, as well as everything the ordinary
recovery needs. It says that the claim was made and is over. It does not say who holds the issue
now, and gives nobody a lease: the next `issue-claim`, the old holder's included, is a new claim
with its own comment. The old comment and the private record of who made the claim stay, as for any
claim that ran out. If the comment arrives only after the recovery was opened, it was still on its
way then, so the 90 minutes start again.

**Only part of a batch was recorded.** A claim covers all of its issues or none. The recorded part
does not make it whole, and the rest is not free, because the gateway keeps one decision per
attempt. Calling the attempt unrecorded would erase a claim that GitHub shows. Calling it made would
let a comment that arrives late count on an issue where it was never proved. It stays held, even
after the lease. If the missing comment does arrive, the claim is whole and one of the first two
rows applies.

**A comment was deleted or edited.** GitHub says who wrote a deleted comment, not what it said, and
names nobody when that account is gone. An edited comment shows only its new text. Either may have
been this claim's, or a later holder's. The gateway never edits its own comments, so any edit is
somebody else's. It does not compare dates, so an old deletion or edit refuses too.

## What still has no way out

A batch recorded in part, an altered comment and an issue with such a deletion or edit stay held for
good. Freeing them would need evidence the gateway does not have: a decision kept for each issue of
a batch, or a record of what a deleted or edited comment said. Neither exists, and neither the end
of the lease nor repeated reads replaces them.

This is about ordinary claims. A claim made from a reservation is never settled here, and
`issue-claim-outcome` ([comparing a reserved claim](../factory-gateway.md#comparing-a-reserved-claim-offline))
only reads one: it settles nothing.

Tested offline with a fake GitHub only. No live claim has been settled this way.
