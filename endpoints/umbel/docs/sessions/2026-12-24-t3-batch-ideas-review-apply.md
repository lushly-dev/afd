# Resume mixed Ideas reviews and whole-review undo

- Date: 2026-12-24
- Area: Ideas review and archive
- Branch: `t3/batch-ideas-review-apply` for [#5623](https://github.com/lushly-dev/afd/issues/5623)

When one undo reverses two folds into the same idea, a capture can leave the same total
on either side of the second subtraction. The kept idea now records the last member
processed by that undo in the same write as the new total. The proposal freezes the
member order. A retry can finish the mark without subtracting twice.
