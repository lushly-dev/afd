# Need N6: a preview key a held call may leave out

- Date: 2026-12-04
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#4247](https://github.com/lushly-dev/afd/pull/4247), on `t3/loam-n6-optional-preview-key`

A mounted entry's `preview` may now list `optional` keys of its `input`
([7.2](../phases/5-copilot/spec.md)). A held call that leaves one out reads its preview without it,
the person confirms that narrower preview, and the call is released as it was given. A call that
lacks a key the preview requires still asks nothing and is refused. The author promises that the
preview read without an optional key shows exactly what the command does without it.

Each key must be a key of `input`, listed once, and at least one key of `input` stays required.
Every reader holds the same rules and, for the shared cases, the same words: the manifest's
`deployment` and plugin readers, `checkProjection`, the desktop's plugin schema, validator and
installed-manifest reader, and the kernel, which names no preview for a declaration it cannot read
whole. The consent text marks such a key "optional". The key is added in place in `loam-plugin.v1`,
deployment v4 and v5 and projection v2 to v5, so readers older than N6 refuse it: upgrade Loam
before deploying a manifest that uses it.

Verified 2026-12-04 on Windows (Hero), uncommitted, after the second review's fixes: the units of
`loam-manifest`, `loam-kernel`, `loam-deployment` and `loam-cli` with one worker; the desktop's
`cargo test --lib`, `--test plugin_lifecycle`, clippy with `-D warnings` and `cargo fmt --check`;
`node --test scripts/plugin-manifest.test.mjs`; `loam-web`'s build, size budget and the Chromium
`host-setup` test.

The re-check found that a project's pinned space reached the send but not a preview that left `space`
out, so for an entry that marks a key optional the preview now takes its values from the pinned input. The
third review found two gaps in that: for such an entry, a pin the preview's read would not receive, because
`preview.input` does not list `space` or the read does not take it, is now refused before anything is asked
(`MOUNT_APPROVAL_UNAVAILABLE`, suggesting the author list `space`), and a call naming
another space than the pin is refused as its send would be, `MOUNT_SPACE_PINNED` with its suggestion. The
kernel's reader also now asks that at least one distinct key of `input` is required, as the manifest's
does, so a repeated key no longer hides an all-optional list. The tests' spaced fixture sends each space
to its own backing server and compares the preview with the sent list of the server the send reached.

An entry that marks nothing optional reads and refuses exactly as before N6. Its older gap stays: a pinned
project whose preview neither lists `space` nor reads by it still previews the server's default space while
the send reaches the pinned one; it is filed as [#4245](https://github.com/lushly-dev/afd/issues/4245).

After the third review's fixes, verified again on Windows (Hero), uncommitted: `loam-kernel`'s units
(2215) and typecheck, `loam-manifest`'s units (1453), `pnpm lint:fix` and `check-file-size` (the shared
preview logic moved to `mounted-release.ts`, which keeps `mounted.ts` under 1,500 lines).

The fourth review found the other direction: a pin the preview's read would receive, while the held
command takes no `space`, showed the pinned space while the send reached the server's default. For an
entry that marks a key optional that is now refused before anything is asked too, suggesting a read that
takes no `space`. The fifth review found that the suggestions also offered dropping `optional`,
which would leave the entry in #4245's gap; neither suggestion offers it now. Each of the three refusals has its own test, and each was watched
failing with its guard removed.

Left: nothing on N6.
