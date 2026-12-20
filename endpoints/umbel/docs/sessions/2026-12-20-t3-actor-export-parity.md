# Memory agents round-trip through the Actor serializer

- Date: 2026-12-20
- Area: phase 6, backends
- Pull request: [#5487](https://github.com/lushly-dev/afd/pull/5487), on `t3/actor-export-parity`
- Issue: [#5484](https://github.com/lushly-dev/afd/issues/5484)

On 2026-12-20 the `archive_memory_agent` integration tests imported a synthetic agent
with a null ID. Embedded exported the null and PostgreSQL 16 omitted the field.
The tests compare each complete export with the original archive written without the ID.

Both importers now use the Actor parser from archive validation (D245). Embedded stores
the serialized Actor, so absent optional fields stay absent on export. Reads and previously
stored rows are unchanged.

On the same day, `cargo test --locked -p umbel-store-postgres --test it archive_memory_agent::`
passed both cases after the fix. An embedded row imported before the fix can still export
an explicit null ID. This change leaves that stored JSON intact.
