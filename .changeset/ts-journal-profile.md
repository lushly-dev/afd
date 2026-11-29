---
"@lushly-dev/afd-core": minor
---

TypeScript servers with a journal middleware now advertise the `journal` 1.0 profile: each dispatch reads its own journal clock and random source (#2890), so every capability in the profile is supported.
