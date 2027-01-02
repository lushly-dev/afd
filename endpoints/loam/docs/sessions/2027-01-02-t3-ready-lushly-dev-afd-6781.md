# Comparing Violet trees

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6781`

For [#6781](https://github.com/lushly-dev/afd/issues/6781), tree comparison now ignores the
order of object keys and still reports reordered lists. When the last other tree disappears,
the editor clears the selection without reading the deleted tree. Hosts without a document
list can still compare a chosen tree.

The regression cases in `port.test.ts` failed on `ccc71f5ed` and passed with the fix.
