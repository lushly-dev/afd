# Memory masking: a credential in the field after a masked one

- Date: 2026-12-25
- Area: the memory plugin (`plugins/memory`)
- Pull request: on `lush/umbel-mask-next-field`

[#5956](https://github.com/lushly-dev/afd/issues/5956): a password in a field after a masked token was
stored. The `credential-assignment` match that starts at `token=` runs on to the next whitespace, and the
pattern's search went on from there, so nothing looked at what the match left in clear.

[#6048](https://github.com/lushly-dev/afd/pull/6048) landed first, from another session. It masks a match's own
later fields, so `token=ghp_…&password=<value>` was already fixed. It cannot see a value that the match does
not reach: `{"token":"ghp_…","password": "<value>"}`, `token=ghp_…;password= <value>`,
`{token:ghp_…,password: <value>}` and `token=<value>;password= <value>` still kept the password. This branch
was merged onto it and adds only that.

`between_pass` in `src/mask.rs` runs after the three passes and searches what they leave in clear, up to the
next mask. `run_on` takes the value of a second key that a mask ends in (`token=<value>;password= <value>`),
and `holds` finds a key in clear whose value runs into the next mask, so the text joined after that mask goes
too (`password= ghp_…:<rest>`), up to the closing quote when the value is quoted. All of it only adds to what is masked. The pack is unchanged.

Checked on Windows with a temporary test, debug build, over the default pack:

- 84,436 generated texts of one to seven fields: no byte `main` masked was left in clear. A made-up password
  counted as missed when `main` masks it in the text from some key before it onwards. `main` missed one in
  3,789 texts and this in 73. In none of those does the password come right after a credential's key: it is
  the value of an ordinary field (`user=<value>`) or text after a separator, where masks stop on purpose.
  A second pass changed 294 and revealed nothing.
- 19 shapes at 64 KiB, 256 KiB and 1 MiB: at most about 2.6 times the time of `main`, and growing with the
  length. `tests/it/long_input.rs` has three more of them.
