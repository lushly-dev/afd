---
"afd-python": patch
---

### Fixed

- **Reconnect after upgrading from a state-only CLI profile.** When an older profile inherited broad directory permissions and has no OAuth store, `afd connect` can now save the connection and secure its state on the first attempt. Existing token stores still require private permissions.
