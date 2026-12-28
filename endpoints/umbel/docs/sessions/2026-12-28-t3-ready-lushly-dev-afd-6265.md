# The person page: old login cookies, and approvals hidden by a newer request

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6265` ([#6265](https://github.com/lushly-dev/afd/issues/6265))

Three faults in `src/person`, each confirmed by a test that failed on `main` at `5d25ec8f7`:

1. The page read only the first eight login cookies, and a browser sends its oldest first, so eight
   older ones hid the current login. It now reads the newest first, up to 64, and a finished login
   to the list and a failed login each clear their cookie.
2. A failed login was answered before the failure was recorded. The page now waits for it.
3. On the local page, a newer waiting or expired decision hid an older approval of the same call.
   Decided ones are now looked at first, then waiting ones, then expired ones.

The cookie code moved out of `page.rs`, which was at its size limit, into `page/cookies.rs`. The
rules are A59 and A60 of the [host-review specification](../plugins/ideas/host-review.spec.md).

Verified on 2026-12-28 with `cargo test --locked -p umbel --test it -- person_paged:: person_pending::
person_page:: person_local::`, before the fix and after it, then the workspace's tests, its clippy
legs and the PostgreSQL suites. A login that took longer than its ten minutes keeps its cookie until
the cookie expires, since the store answers it as it answers a replayed one (A59).
