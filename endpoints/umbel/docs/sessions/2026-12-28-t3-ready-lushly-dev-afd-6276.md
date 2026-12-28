# Store errors the doctor and store-check hid or misread

- Date: 2026-12-28
- Area: doctor, stores
- Pull request: on `t3/ready-lushly-dev-afd-6276`

For [#6276](https://github.com/lushly-dev/afd/issues/6276), found by study #6236. Each fault had a
failing test on `main` (`ec80fa222`) before its fix:

1. A memory store that does not open now fails `stores.memory`, where its space was skipped as if
   it were on PostgreSQL. The modes and backup checks still read its files.
2. `stores.version` names every space whose store is not served, with the advice for each, where
   it kept only the last one.
3. `store-check` gives a store that does not open the advice it already gave a check that fails
   (#3934): a busy, unreachable, frozen or moved space is never told to move `store.sqlite3` aside.
   Nor, after review, is a store that needs only an upgrade or a migration.
4. An unreachable PostgreSQL space fails `records.declared` only when a loaded plugin declares a
   kind there, and `records.own` only when it has an own collection.

Verified with `cargo test --locked -p umbel --features store-postgres --test it -- doctor_stores::
doctor_backends::` and the local gates the pull request lists.
