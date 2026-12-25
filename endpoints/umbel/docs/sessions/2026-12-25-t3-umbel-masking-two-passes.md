# Memory masking: the union of a rewriting pass and an original-text pass

- Date: 2026-12-25
- Area: the memory plugin (`plugins/memory`)
- Pull request: on `t3/umbel-masking-hybrid`

`Hygiene::mask` ran each pattern over the text the earlier patterns had rewritten and kept whole any
match that held a `[REDACTED:` mark. What that kept depended on the pack's order:

- [#5744](https://github.com/lushly-dev/afd/issues/5744): a password before a token, joined by `&`,
  stayed in clear inside the assignment's kept match.
- [#5833](https://github.com/lushly-dev/afd/issues/5833): the rest of a value after an earlier mask,
  `api_key=AKIA…:<rest>`, stayed in clear. So did the start of a value before a mask, the rest of a
  token whose middle an earlier pattern masked (`Bearer AKIA….<rest>`), and a credential whose key a
  token's match took in (`bearer X.password: <value>`).

The new `src/mask.rs` repeats that pass step for step, tracked as stretches of the original text, and
adds a second pass of every pattern over the text as given. The union of the two is masked, so every
byte the old masking hid is hidden. The rules are in the phase 3 specification, step 5's implementation
note 9, which also gives the new meaning of a count: one per mask written.

The pack's `github-token` pattern is now two entries of one kind: the stateless token first, then the
classic tokens. In one pattern, a chain of classic tokens joined by dashes made each match read the
rest of the chain: 64 KiB took 65 ms and 1 MiB 16 s. Each entry matches what its branch did, and the
chain now takes under 10 ms for 1 MiB. A pack that copies the old single pattern still loads and masks
at least what it did, as slowly as before on such a chain.

Measured 2026-12-25 on macOS, release build of the plugin's own `mask.rs` in a local harness, against
the masking and pack on `main`:

- The rewriting pass, over about 1.4 million generated texts on each of three seeds, with 32,000
  generated packs whose patterns cut into masks, match nothing or match inside other matches: the
  text it writes is the old masking's, byte for byte, every time.
- Three seeds of about 2.3 million generated texts each, over the default pack: no text had a byte
  the old masking hid left in clear. Joined tokens followed by a credential, which the old masking left
  in clear in about 32 %, are all masked.
- About 4.25 million more texts per seed, over the default pack and ten made-up packs that match
  inside masks, anchor, overlap or match nothing: again no byte the old masking hid was left in clear.
- A second pass revealed nothing. It changed 0.9 % of the random texts holding a secret, where it
  changed 0.03 % before, and about as often as before in the other two kinds of text. No test in the
  suite checks this.
- On this repository's Markdown, code and JSON (about 167 MB), the masking differs from the old in
  seven pieces of code: this change's own tests and `mask.rs`, which hold made-up secrets in the shapes
  it fixes, and two tests' PEM fixtures, where it also masks the `\n` escape after the key.
- Each pattern now searches the text in both passes. Masking takes at most 7.3 ms for 64 KiB and
  0.11 s for 1 MiB, and up to about 3 times the old on most shapes. Five shapes take longer, each
  under 1.2 ms for 64 KiB and growing with the text's length: a private key block holding access
  keys or tokens, 3 to 8 times (the highest measured by a reviewer); a key block holding classic
  GitHub tokens, 4 to 5 times; a run of unclosed `[REDACTED:` marks, about 5 times; a run of closed
  marks, about 4 times; and a run of bare keys such as `password=`, about 3.5 times (the last three
  measured by a reviewer).

A quoted value before a token is masked up to the quote that closes it, so a password holding one
of `"'&,;` is masked whole. Against the same masking without that rule, it changed none of the
repository's pieces, masked more in some generated texts and less in none, and left the times above
as they were.

The tests the PR's test plan names failed on the base and pass with the change; the others guard shapes
the base already masked.
