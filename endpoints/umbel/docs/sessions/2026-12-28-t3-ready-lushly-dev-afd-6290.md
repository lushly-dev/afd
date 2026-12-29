# Limit full reads when the curator plans and reports status

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6290`

For [#6290](https://github.com/lushly-dev/afd/issues/6290), the curator counts every eligible
note toward its rotating scan but opens only those needing verification. Replacements,
citations and open reviews share metadata lookups. Status reuses the candidate records
and checks applied sources against a paged listing of the caller's live memories.

On synthetic SQLite data, the median of nine timed calls after a warm-up fell from
1,192 to 52 ms for 2,000 notes with none due, from 1,347 to 103 ms with 100 due,
and from 538 to 147 ms for status with 500 applied candidates. Each note cited one
shared source. Full command outputs matched, including a run with 500 open reviews.
