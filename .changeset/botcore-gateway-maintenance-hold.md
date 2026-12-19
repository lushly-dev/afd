---
"lushly-botcore": minor
---

### Added

- **The factory gateway holds its writes during an update** ([#5040](https://github.com/lushly-dev/afd/issues/5040)). `factory-gateway-admin maintenance hold|release|status|wait` places and lifts a hold in the data directory. While a hold is in place, every write, bundle uploads and `gateway-wait`'s delivery cursor included, refuses before it reads or changes anything: `GATEWAY_UNAVAILABLE` with `details.reason: "maintenance"` and `outcomeKnown: true`, so callers keep the work and repeat the same call later. The startup replay of security reviews and the wake loop's claim releases wait for the hold to lift, reads keep answering, and `gateway-status` shows `maintenance`. The service writes `maintenance/ack.json` every second, naming the hold it sees, its process, the revision it started as and the writes in flight. The Linux updater, `install-linux.sh`, uses the hold to drain before it stops the service, and keeps the hold until the new release, or the release it went back to, has acknowledged it. It refuses, before changing anything, to update a running release that cannot hold writes.
