# Violet inspector edits are kept and never written over newer values

- Date: 2027-01-01
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-5849-2` for [#5849](https://github.com/lushly-dev/afd/issues/5849), part 2 of 2

Switching tokens, nodes or tabs could drop typed and staged edits, and staging a second token
could write over a newer value of the first. The inspector now keeps edits for each document,
node and token until they are applied or discarded, or the page reloads. Each change in
`violet-change-preview` may carry the `original` value it was worked out from, and the preview
fails with `CONFLICT` when that value has moved (scenario 16). The inspector then keeps the
person's text and offers **Load the new value**.

On January 1 the Chromium test showed `#111111` replacing a newer `#222222`, and passed with the
change. Edits are held in the page, so a reload still loses them.

Review found races between a slow preview and typing, discarding, applying or reopening the
inspector, and focus lost when a conflict disabled a button. Work on one node now runs in one
queue, and Apply sends only the preview the person saw.
