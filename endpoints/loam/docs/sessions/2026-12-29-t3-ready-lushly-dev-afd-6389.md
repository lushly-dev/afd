# Loading required choices in the console

- Date: 2026-12-29
- Area: phase 1, app contract
- Branch: `t3/ready-lushly-dev-afd-6389` ([#6389](https://github.com/lushly-dev/afd/issues/6389))

Loading an object keeps a missing required choice blank, even when its schema
has a default. An unfinished variant stays open when its required choices
match the input, so the form can point to the missing field.

An incomplete shell-open section keeps its path when its kind identifies it.
The regression test failed on the first fix. On December 29, all 34
form-load tests passed afterward. The web budget measured 56,282 bytes for
settings and 126,276 for console. The generic JSON control still accepts
a numeric cap on the person variant. The command validates that input.
