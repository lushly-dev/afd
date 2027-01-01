# Keep a Violet edit when the new value cannot be read

- Date: 2027-01-01
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6639` for [#6639](https://github.com/lushly-dev/afd/issues/6639)

The inspector reads the token named by **Load the new value** before removing its edit.
If the token is gone, the error leaves the edit in place for retry or discard. A late read
cannot remove a changed edit or follow the person to a different token.

On January 1 the Chromium cases in `inspector-drafts.test.ts` failed on main and passed with
the fix. They cover a draft, a staged edit, another token's pending row and a selection change.
