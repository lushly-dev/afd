---
"lushly-botcore": minor
---

### Added

- **The factory gateway runs on Linux under systemd** (#3892): `botcore_factory.gateway.listen` renders and checks a systemd unit from the host's listen file (`render --format systemd`, `check --unit`, `url --unit`), beside the launch daemon it already handled, for the new `install-linux.sh`, `reconfigure-linux.sh` and `import-data-linux.sh` in `docs/operations/factory-gateway/`.
