# Violet tokens stored in parts are read-only in the inspector

- Date: 2027-01-01
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-5849` for [#5849](https://github.com/lushly-dev/afd/issues/5849), part 1 of 2

The inspector showed a shadow stored in parts as JSON text in a field, and refused that text
when it was staged. It now lists the parts as stored, with aliases as raw text, and says why
they can't be edited there. Layered shadows, borders, typography, transitions, gradients,
lists, platform values and `{ ref }` objects each have their own reason. CSS-text shadows and
whole-token aliases keep the field. `violet-token-lineage` also returns the token's `type`.

On January 1 the new Chromium tests failed before the change and passed after it, at 240, 272,
300 and 520 pixels. Axe found that a long read-only inspector could not be scrolled by keyboard;
the parts are now a focusable group. Part 2 keeps drafts and staged changes. The editor for the
parts waits until someone has shadows stored this way.
