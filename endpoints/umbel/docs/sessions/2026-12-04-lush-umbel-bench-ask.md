# The retrieval benchmark: `ideas-ask` on Perspectrum

- Date: 2026-12-04
- Area: every other area
- Pull request: [#4093](https://github.com/lushly-dev/afd/pull/4093), on `lush/umbel-bench-ask` (part of [#4039](https://github.com/lushly-dev/afd/issues/4039))

`umbel-bench run --dataset perspectrum` measures `ideas-ask`. It records no figure: the dev and
held-out runs are made from `main` in a pull request of their own.

- **The dataset.** Perspectrum 1.0 (CC BY-SA 4.0), the owner's decision of 2026-12-04: 907 debatable
  claims, each labelled with perspectives for and against. Two files are pinned by SHA-256 at one
  commit of the authors' repository, and only claim ids are committed.
- **The mapping.** One workspace a side holds every perspective its claims are labelled with. Each
  claim is asked as it stands, and any of its labelled perspectives is a hit.
- **The split.** The authors' own split shares 851 labelled perspectives between its test side and
  the rest, so `perspectrum.v1.json` is cut by group: 453 claims for dev and 454 held out, with no
  text on both sides. TaPaCo's grouping moved to `pairs::groups_by_sentence`, which both use.
- **Words only.** `ideas-ask` has no meaning lane, so `--model` is refused with this dataset.

One whole dev run from this branch finished in about eight minutes at a load of about 30, with all
453 claims scored and nothing cut by the output budget. It was made from a changed tree, so its
figures are not recorded.

Verified 2026-12-04: `cargo test --locked -p umbel-bench -- --include-ignored` (154 passed) against a
release `umbel-first-party` with `embed-static`, the Umbel workspace's `clippy -D warnings`, and
`split-check` for `perspectrum` and `tapaco-en`.
