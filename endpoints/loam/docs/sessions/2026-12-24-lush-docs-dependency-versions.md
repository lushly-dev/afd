# The identity specification names Better Auth 1.7.31

- Date: 2026-12-24
- Area: phase 3, identity
- Pull request: on `lush/docs-dependency-versions`, after [#3747](https://github.com/lushly-dev/afd/pull/3747)

[#3747](https://github.com/lushly-dev/afd/pull/3747) pinned the Better Auth packages at 1.7.31 and the
[specification](../phases/3-identity/spec.md) still gave 1.7.26 as the pin. Its pins and its test host now say 1.7.31.

- **The environment audit was compared, not redone.** The published packages of 1.7.26 and 1.7.31 hold the same
  `process.env` expressions, the same number of times. The audit's line numbers are still 1.7.26's.
- **Left as it was:** the notes on how Better Auth 1.7.26 behaves. They were read from that version and nobody has
  read them again on 1.7.31.

The host image's Containerfile no longer dates its base image digest, which Dependabot moves.
