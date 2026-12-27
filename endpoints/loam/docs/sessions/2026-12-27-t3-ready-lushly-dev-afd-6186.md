# Keep a search typed as Projects opens

- Date: 2026-12-27
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6186` for [#6186](https://github.com/lushly-dev/afd/issues/6186)

On its first read the hub takes the text already in the field when there is no saved search.
A saved search still wins on return from a project. Changing people still clears the field first.

On 2026-12-27 the Chromium test in `scope/project-hub.test.ts` typed `shelf` before the hub had
a host. The field emptied on the base build. With the fix it kept the text and showed only Labels.
The return and change-of-person cases passed in the same run.
