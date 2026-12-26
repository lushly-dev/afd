# Memory masking: a credential in the field after a masked one

- Date: 2026-12-25
- Area: the memory plugin (`plugins/memory`)
- Pull request: on `lush/umbel-mask-next-field`

[#5956](https://github.com/lushly-dev/afd/issues/5956): after #5918, `token=ghp_…&password=<value>` still
kept the password. The match that starts at `token=` runs through both fields, its mask stops at the `&`,
and the pattern's search went on from the end of the match, so nothing looked at the second field.

`between_pass` in `src/mask.rs` runs after the two passes and searches what they leave in clear, up to the
next mask. `run_on` takes the value of a second key that a mask ends in (`token=<value>;password= <value>`),
and `holds` finds a key in clear whose value runs into the next mask, so the text joined after that mask goes
too (`password= ghp_…:<rest>`). Text joined after a mask is now masked after every mask of a match, not only
the last. All of it only adds to what is masked. The pack is unchanged.

Checked on Windows with a temporary test, debug build, over the default pack:

- 91,618 generated texts of one to five fields: no byte `main` masked was left in clear. A made-up password
  counted as missed when `main` masks it in the text from some key before it onwards. `main` missed one in
  5,694 texts and this in 13; those looked at are ordinary fields (`user=<value>`) or text after a separator,
  where masks stop on purpose. A second pass changed 171 and revealed nothing.
- 17 shapes at 64 KiB, 256 KiB and 1 MiB: at most about 3.5 times the time of `main`, and growing with the
  length. `tests/it/long_input.rs` has four of them.
