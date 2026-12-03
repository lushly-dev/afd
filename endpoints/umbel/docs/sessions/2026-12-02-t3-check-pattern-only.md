# Unknown tags beside a library of patterns alone

- Date: 2026-12-02
- Area: the `components` plugin
- Issue: [#3890](https://github.com/lushly-dev/afd/issues/3890), done in [#3915](https://github.com/lushly-dev/afd/pull/3915)

A pack that holds only patterns, as Loam's does, declares a tag prefix and no component, so `components-check`
called every tag of that prefix unknown, in markup the pack itself serves too, and `components-brief` listed each as
not found. The prefix of a library that lists no component no longer counts in either (`select::prefixes`), and the
[specification](../plugins/components/spec.md) says so in 6.2, section 7 and Amendment A30. The library is still named
in the check's answer and its copy markers are still read.

Verified 2026-12-02 by two tests in `tests/it/check.rs`, one for each command: with such a library beside the example
one, its tag is not reported and a misspelled `example-*` tag still is. Both fail without the change.
