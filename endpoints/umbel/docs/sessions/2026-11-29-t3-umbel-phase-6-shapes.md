# Phase 6 step 1: the backend shapes

- Date: 2026-11-29
- Area: phase 6, backends
- Pull request: [#3219](https://github.com/lushly-dev/afd/pull/3219), on `t3/umbel-phase-6-shapes` ([#3197](https://github.com/lushly-dev/afd/issues/3197))

Phase 6's configuration keys are workspace configuration version 9, not the specification's 6: under
D170 the branch that lands a number second takes the next one, and versions 6 to 8 went to the
records lane, `[person]` and the records quota first. `schemas/workspace-config.v9.json` is version
8 with `[backends.<id>]`, `[keyring]` and its key service, `[deployment]`,
`store.max_freeze_minutes`, `spaces.<id>.backend` and a collection's `source`. The host reads and
checks them in `src/workspace/backends.rs` with every rule of section 2.1, each refused as
`WORKSPACE_CONFIG_INVALID` naming its key, and nothing acts on them: every space is still served
from the embedded store. Versions 1 to 8 read as before, as version 9 with every space embedded;
before 9 the new keys are refused and `spaces.<id>.backend` stays reserved. `umbel init` writes 9.
The space archive manifest and item lines, the move record and the certification report have their
version 1 schemas and examples, with constants in `src/versions.rs`, and `architecture.json`'s
surfaces were regenerated with `UMBEL_UPDATE_SURFACES=1`. D142 and section 2.1 carry a dated
amendment, and the specification an "Amendments from step 1" section with what the step settled
that the specification left open (port, roles and secrets, the key service's required keys, the
archive items' field names).

Verified 2026-11-29 on macOS: `cargo test -p umbel --test it config_v9` (15 tests) and
`schemas::` (77 tests, the new `schemas/phase6.rs` among them) passed, as did `versions::` after the
surfaces were regenerated.

Left for later steps: the store traits (step 2) and everything that acts on the keys (step 5 on).
