# Memory masking: more of a match's text beside a mask

- Date: 2026-12-25
- Area: the memory plugin (`plugins/memory`)
- Pull request: on `t3/umbel-masking-beside-a-mask`

After the two-pass masking (`2026-12-25-t3-umbel-masking-two-passes.md`), a match that holds a mask
masked the pattern's own match before the mask and the text joined to it on either side. This change
masks more beside such a mask, in a pass of its own that can only add masks:

- **A second original-text pass.** The original-text pass runs again with more rules for the text
  beside a mask, and the masks are the union of all three passes. The first two are unchanged, so
  nothing they mask is left in clear, and a rule of the new pass that misses something only fails to
  add a mask.
- **The pattern's own matches beside a mask**, before the first and after the last, are each masked
  from where they start to the earliest end of a match from there, or to its whole end when a later
  match ends sooner, up to 8 on each side, an empty match counted; after the eighth, the rest of
  that side is one mask. So `{"token":"ghp_…","password":"<value>","name":"bob"}` and
  `token=ghp_…&password=<value>&user=bob` lose the password, and their other fields stay readable.
- **A quoted value after a mask** is masked up to the quote that closes it when that quote is within
  the match, so `"password":"ghp_…;<rest>"` loses the rest of its value.

The rules are in the phase 3 specification, step 5's implementation note 9.

Measured 2026-12-25 on macOS, with a release build of the plugin's own `mask.rs` in a local harness.
"Left in clear" compares which bytes of the input each masking hides:

- Against the two-pass masking (`58f8a02`) with the same pack: no input had a byte it hides left in
  clear. That held over 6 million generated JSON, query string and config texts, about 2.27 million
  generated texts on each of three seeds over the default pack, about 4.25 million on each of three
  more seeds over the default pack and ten other packs, most of them made up to match inside masks,
  anchor, overlap or match nothing, and 1.4 million texts over generated packs on each of three seeds.
- Against the plugin's masking before #5744 with its pack: the rewriting pass writes the old text
  byte for byte over 2.46 million inputs and 128,000 generated packs on each of three seeds, and no
  input had a byte the old masking hid left in clear.
- On this repository's Markdown, code and JSON, the masking differs from the two-pass masking in one
  piece, `mask.rs`, with 86 bytes more masked in its own test data. It differs from the masking
  before #5744 in seven pieces of code, 542 bytes more: five in the plugin's own sources and tests,
  which hold made-up secrets, and two tests' PEM fixtures outside it, as the two-pass change did.
  Masking again changed two of those pieces: `mask.rs`'s own test data, and `tests/it/hygiene.rs`,
  which the two-pass masking changed too.
- Times are as the specification gives them: the second pass takes up to about 2 times the two-pass
  masking's time on most shapes, and 3.3 to 4.5 times on a match beside a mask that holds a run of
  its own pattern's matches, under 1.4 ms for 64 KiB. A pack that copies the old GitHub token
  pattern takes about 0.18 s for 64 KiB of classic tokens joined by dashes, against about 0.12 s for
  the two-pass masking and 60 ms before #5744, since each pass runs that pattern's slow search.

Each new rule's tests failed on the commit before it and pass with it. A unit test checks, on
generated texts over the default pack and two made-up ones, that masking hides every byte the first
two passes hide; it fails when the first original-text pass is left out. Another checks that a mark
one pass keeps and another masks is masked.
