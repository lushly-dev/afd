---
"@lushly-dev/afd-auth": minor
---

Added `BetterAuthSessionAdapter` as a session-only Better Auth adapter alongside `BetterAuthAdapter`, allowing browser hosts that provide their own session, passkey, and organization commands to use Better Auth sign-in, sign-out, refresh, and cross-tab session synchronization without constructing or bundling the unused management capability helpers. `BetterAuthAdapter` keeps its existing public surface unchanged.
