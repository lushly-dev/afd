# Remove test packages at suite teardown

- Date: 2027-01-01
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6594` ([#6594](https://github.com/lushly-dev/afd/issues/6594))

The browser and mounted helpers record the directory before packing so teardown
also removes partial packages. Teardown waits for cached packs and all removals.
On Windows at 478b297761, save-file.test.ts left the Hello package and its private
copy. mounted.test.ts left the Hello and Umbel packages. With the fix, all five
tests passed and each suite left zero entries. Adding an intentional failure to
each suite also left zero entries. The temporary failures were removed.
