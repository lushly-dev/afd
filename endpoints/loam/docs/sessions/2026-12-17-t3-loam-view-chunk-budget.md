# Share the view host’s worker import and broker messages

- Date: 2026-12-17
- Area: phase 7, builder
- Pull request: [#5376](https://github.com/lushly-dev/afd/pull/5376), on `t3/loam-view-chunk-budget` (Refs [#4668](https://github.com/lushly-dev/afd/issues/4668))

The view and handler paths share a lazy import of the worker chunk. Each still loads it only on demand. The view host reuses notification names and sends the same method-not-found response for missing optional methods.

On Node 26.13.1, the production web budget measured `viewMinified` after surfaces at 31,123 bytes on `6a7e8f811` and 30,670 after rebuilding chrome and web. That saves 453 bytes and beats the 30,739 target against the original 31,050. Adding 2% and rounding up to ten lowers the ceiling from 31,620 to 31,290.

Of 55 rows, 53 measured the same. Copilot panel gzip fell from 55,076 to 55,063 bytes. Substituting only generated filenames in the baseline reproduced all 196 files outside the view chunk byte for byte. All other ceilings stay unchanged.
