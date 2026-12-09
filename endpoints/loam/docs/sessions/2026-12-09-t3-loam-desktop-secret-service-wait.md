# The desktop suite's Secret Service wait

- Date: 2026-12-09
- Area: every other area
- Issue: [#4724](https://github.com/lushly-dev/afd/issues/4724), under epic [#3396](https://github.com/lushly-dev/afd/issues/3396)
- Branch: `t3/loam-desktop-secret-service-wait`

`Desktop on Linux` installs gnome-keyring for #3576's step and then runs the desktop suite on a plain
`dbus-run-session` bus with no keyring daemon. That bus can activate `org.freedesktop.secrets`, but the
activation never completes, so each `nokey` send in `test/models.test.ts` waited 25 s in
`secret-tool lookup` before it was refused with `COPILOT_KEY_MISSING`. That cost about 50 s per run.

`test/session-bus-config.sh <dir>` now writes a session bus configuration and prints its path. The bus
can activate every service in the installed session service directories except one named
`org.freedesktop.secrets`. It leaves out the stock configuration's transient service directory and
`session.d` drop-ins, and keeps its limits and its socket in `/tmp`. The workflow's desktop step runs
`dbus-run-session --config-file "$bus_config" -- xvfb-run -a …`, so the test-discovery check still sees
the suite. With no service file for the name, `secret-tool` fails at once and the refusal is the same.

Verified 2026-12-09 on shadow-3:

- `secret-tool lookup` takes 25,040 ms on a plain `dbus-run-session` bus and 95 ms on the new one,
  which still lists `org.a11y.Bus` as activatable.
- `test/models.test.ts` passes 10 of 10 on the new bus. The two `nokey` tests take 163 ms and 24 ms.
- The whole desktop suite on the new bus: every file passes but `test/boot.test.ts`'s D52 row, whose
  S2 takes 6,822 ms against its 2,000 ms ceiling. It fails the same way on a plain bus (8,461 ms):
  this disk's write time, which CI enforces only off hosted Linux runners (#1408).
- `scripts/check-test-discovery.mjs` passes.
