# Curator runs read every memory record and clear a refused review's old proposal

- Date: 2026-12-28
- Area: phase 4, curator
- Pull request: on `t3/ready-lushly-dev-afd-6262`

Fixed both faults filed in [#6262](https://github.com/lushly-dev/afd/issues/6262) in
`endpoints/umbel/plugins/curator/src/`:

1. `read::scan` stops listing once it has found `max_gets` eligible records and continues from the
   last record it listed, so a run no longer moves `scanAfter` past records it did not read.
   `remaining` counts what the run left. `curator-candidates` still lists and counts up to
   `max_records`, and the limits are unchanged.
2. A review refused with `PROPOSAL_KEY_REUSED` or `PROPOSAL_DRAFT_MISMATCH` stays `ready` with its
   proposal and the moved-on draft number, as a candidate does: the next run withdraws the old
   proposal and the one after drafts again. Other refusals still wait `every_hours`.
3. From the review: a stale draft whose withdrawal did not fit the batch's 50 is no longer drafted
   over in the same run, which lost the old proposal's id; a later run withdraws it.

A review record the old code already left `refused` with its proposal id is not repaired: it is
refused again each `every_hours` until a person decides the old proposal.

The phase 4 specification (sections 4.1 and 7.3, step 4's amendment 3 and step 5's amendments 2, 5 and 8)
says so.

Verified 2026-12-28: `the_scan_continues_from_the_last_record_the_reading_limit_allowed` and
`a_review_refused_for_its_used_key_is_withdrawn_then_drafted_again` failed on `087b91f62` before the
fixes and pass after, as does `a_stale_draft_past_the_withdrawal_cap_is_not_drafted_over`.
