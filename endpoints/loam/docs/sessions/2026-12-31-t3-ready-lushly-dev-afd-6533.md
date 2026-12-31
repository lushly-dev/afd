# Console keeps past calls with retired choices intact

- Date: 2026-12-31
- Area: every other area
- Issue: [#6533](https://github.com/lushly-dev/afd/issues/6533) on `t3/ready-lushly-dev-afd-6533`

Loading a past call with an unavailable optional choice opens the original input in JSON.
The Console checks what the controls can retain even when another field is unfinished.
The regression failed on main at `f129e382` and passed in the Console form loading suite
on December 31. A choice still on offer round-trips through the form.
