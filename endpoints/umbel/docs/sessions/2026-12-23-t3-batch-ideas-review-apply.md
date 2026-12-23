# Resume interrupted affirmations in Ideas

- Date: 2026-12-23
- Area: the ideas plugin and its host records
- Branch: `t3/batch-ideas-review-apply` for [#5623](https://github.com/lushly-dev/afd/issues/5623)

For 250 affirmations in a 500-proposal review the synthetic host counted 250 decisions
and 250 individual puts before the change. The same test now counts 250 decisions and
two batches of 250 puts. The first stores plans and the second marks the results.

The other decision kinds and mixed parts still use the original apply path. They need
separate recovery rules, including a receipt on the kept idea for duplicate sightings.
