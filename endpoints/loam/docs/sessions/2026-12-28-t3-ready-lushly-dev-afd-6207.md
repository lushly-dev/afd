# Project changes from an older window

- Date: 2026-12-28
- Area: every other area
- Pull request: branch `t3/ready-lushly-dev-afd-6207` for [#6207](https://github.com/lushly-dev/afd/issues/6207)

Project updates read the stored project inside the write gate and preserve fields
the caller left alone. Before asking for confirmation to create, move or import
a document, Loam checks the target project's stored status too.

On December 28 the kernel's scope and document suites passed with two windows
sharing a memory store. The web build passed its existing size limits.
