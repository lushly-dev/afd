# The doctor's gateway callers and sign-in-only providers, and stray space members (#6266)

- Date: 2026-12-28
- Area: phase 5, auth and hosted
- Branch: `lush/umbel-signin-checks-6266`

Fixed the three faults of [#6266](https://github.com/lushly-dev/afd/issues/6266):

1. `auth.person` counts the gateway's namespace as having callers, so in mode `gateway` a namespace
   without a person login is warned about. The message says "callers", not "token callers".
2. The doctor asks a sign-in-only provider (`access_tokens = false`) for its OpenID Connect
   discovery document alone and checks the key set that document names, as the person page does. An
   issuer of access tokens is still read RFC 8414 metadata first. A sign-in-only provider with no
   OpenID Connect document now fails `auth.issuers` and `auth.subjects` too, not only `auth.person`.
3. The scope rules leave a call open when its input names a `space` or `spaces` the command does
   not take, so the space check's `VALIDATION_ERROR` answers it instead of a 403. Both read one
   rule, `scopes::stray_members`, so a plugin command that takes neither member is covered, and a
   mounted tool's own arguments and a pipeline's for its steps are still left alone. The scope gate
   refuses an open decision, so such a call never runs. A null member still names nothing. The
   person page refuses such a call before it asks anyone.

Known limits, unchanged by this step: a schema that omits `additionalProperties` has AFD drop the
member before the space check, so the call is decided and run on what is left; and a gated command
started as a task answers any open scope decision with an `INSUFFICIENT_SCOPE` naming no scope, a
refusal still, from AFD's task runtime.
