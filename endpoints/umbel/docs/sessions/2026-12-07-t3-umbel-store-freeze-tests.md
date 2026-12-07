# Store tests: freeze order, a capability register and two new differentials (#4110, #4547, #4542)

- Date: 2026-12-07
- Area: phase 6, backends
- Pull request: on `t3/umbel-store-freeze-tests`

Three test issues from the store backends review and its predecessors, one commit each.

**#4110.** Each case has a test that fails when its fix is reverted, as checked on 2026-12-07:

- The embedded store's `freeze` and `check` take testkit hooks (`store-embedded/src/admin_hooks.rs`).
  One runs at the end of the freeze's roll-forward, in the same call, so moving the roll-forward
  ahead of the lock moves the hook too. Another plants a read error in each of `check`'s eight
  reads, memory's included.
- `admin_seams::no_erasure_starts_between_a_freezes_roll_forward_and_its_mark` failed once the
  roll-forward moved ahead of the lock.
- `a_check_returns_what_its_reads_meet_past_the_gate` failed once the access read's passthrough was
  removed, and again with memory's removed.
- On PostgreSQL, a hook just before the rotate path destroys a root:
  `keyring_rotate_destroy::rotated_root_destruction_waits_on_the_root_lock_and_reports_a_refusal_as_committed`
  failed with the lock removed, and again with `committed: None`.

**#4547.** `store/capabilities.json` names all 24 trait default bodies (13 under six of its seven
capabilities, 11 as conveniences) and each backend's answer to each capability. A "no" names an
issue (#4544) or a decision (D82, D133). PostgreSQL's `memory_change_traces` answered "no" with #4548
until #4594 landed it; the probe and the issue check both caught the change, and the register now
says "yes". Three checks hold it:

- `umbel-store`'s `capability_register` scans the trait sources both ways. It failed
  on a planted `UsageStore` default. A signature ends at its first `;` or `{` outside parentheses,
  so one-line defaults such as `fn noop(&self) {}` are found; the fixture failed on the earlier
  line-end rule.
- `umbel-store-postgres`'s `capability_register` asks each backend. It failed when PostgreSQL's
  `keeps_input` was set to true. It also checks that the default answers it recognises are still
  `umbel-store`'s wording.
- `scripts/check-store-capabilities.mjs`, in the check job, fails once a named issue is closed. It
  failed on a copy of the register that named closed #3935.

**#4542.** Two seeded differentials, `differential_state` and `differential_archive`, run in the
backends job's Test step. A scheduled or manual run takes them ten times larger
(`UMBEL_DIFFERENTIAL_FULL_STATE`, `UMBEL_DIFFERENTIAL_FULL_ARCHIVE`).

- Host state runs 600 operations over limits, nonces, usage, tasks and person decisions. It
  compares the value, the error's kind and the order.
- Archive import plants 19 faults (and a control with none) in an exported archive, each alone and
  then in seeded combinations of one to three, and imports each into a fresh space. Each fault
  alone must apply to both exports.
- Each excuses a difference only through a `KNOWN` list whose entries name #4539 and a section 4
  row. An entry fails as stale once nothing carries it or the backends agree; an archive entry is
  met only by its fault alone.
- Each caught real differences before its list was filled: rows 7 and 10 in host state, rows 18,
  20, 21 and 22 in archive import.
- Each has a fixture that catches a drifted side.
- Rows 7 and 10 leave state that differs for the rest of a run: an eviction tie is common (dead
  leases finish together), and embedded fails a whole batch where PostgreSQL skips one record.
  While their entries stand, the seeded sequence evicts no task and sends a repeated usage record
  alone; a tagged probe after it meets the tie. Removing either entry turns the shaping off, and
  each removal was watched failing.
- No fault reaches row 19.
- The full runs passed on 2026-12-07 in debug builds: 6,000 operations in 26 s, and 260 archives
  (each fault alone, then 240 seeded combinations) in 173 s.

Left: #4539 settles the rows and removes their entries.
