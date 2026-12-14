# Prepare the Windows archive for the next Umbel preview

- Date: 2026-12-13
- Area: every other area
- Pull request: [#5137](https://github.com/lushly-dev/afd/pull/5137) (draft)

Both binaries report `0.1.0-preview.1`. The server metadata and container default use
the same version. Windows joins the build and smoke matrices with a ZIP containing both
executables and no PostgreSQL backend. The desktop bundle includes macOS and Windows.

[Windows readiness](https://github.com/lushly-dev/afd/pull/5005) covers section 3.4.
Both Windows slices passed in the [merge group](https://github.com/lushly-dev/afd/actions/runs/49167116978).
The local packaging tests use synthetic binaries to check the four archives, checksums,
the two Linux images and the desktop bundle. The owner still controls tagging and release.
