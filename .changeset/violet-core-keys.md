---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

API keys move from violet-afd into violet-core ([#1781](https://github.com/lushly-dev/afd/issues/1781)), so a host that is not built on AFD can keep and check Violet's keys. They arrive in two subpaths:

- **`@lushly-dev/violet-core/keys`** holds the key scopes (`API_KEY_SCOPES`, `ROOT_SCOPE` and the rest), the `KeyStore` contract and `createMemoryKeyStore`. It uses Web Crypto only, so it runs in a worker.
- **`@lushly-dev/violet-core/keys/seeds`** is Node-only (`node:crypto`). It holds token generation and hashing, and the check of a `VIOLET_API_KEYS_JSON` seed list.

violet-afd's root and `./commands` still export the same names, now from violet-core. `violet-afd/worker` loads neither the key seeds nor webhook delivery.
