# Keep choices when an approval needs a fresh sign-in

- Date: 2026-12-29
- Area: phase 5, auth and hosted
- Pull request: on `t3/ready-lushly-dev-afd-6394` ([#6394](https://github.com/lushly-dev/afd/issues/6394))

When a sign-in is too old to approve, both stores now save that page's choices as they do on Next
and Previous. The decision stays pending and the sign-in remains unspent. The age limit is unchanged.
See A61 in the [host-review specification](../plugins/ideas/host-review.spec.md).

On 2026-12-29 the two `person_paged::signing_in_again_keeps` cases and the `person_decision` store
comparison failed on `4b0c54ef8` and passed with the fix. The hosted tests cover one page and approval
from page 1 after leaving an item out on page 3. The store comparison checks SQLite and PostgreSQL.
