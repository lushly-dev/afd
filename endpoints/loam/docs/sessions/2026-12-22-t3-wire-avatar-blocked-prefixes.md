# `[avatar] blocked_prefixes`: a deployment names its NAT64 prefixes

- Date: 2026-12-22
- Area: phase 3, identity
- Pull request: on `t3/wire-avatar-blocked-prefixes`, for [#5592](https://github.com/lushly-dev/afd/issues/5592)

The avatar import could already refuse a network's own NAT64 prefixes, but only from code. `loam.server.toml` now
takes `[avatar] blocked_prefixes`, up to 16 IPv6 CIDR prefixes, and `openProvider` adds them to the import's settings,
so `start` and `bootstrap` both apply them. The list only adds refusals. Without it, nothing is passed and the import
is unchanged.

- **An invalid prefix stops the server** as `HOST_CONFIG_INVALID`, naming the entry and never quoting it. A host unit
  holds the file's rule to the import's own `parseIpv6Prefix`.
- **The refusal no longer names the prefix or the address.** `/update-user` returns the import's reason to the person,
  which named both. The configuration is never served, so the reason, and the server's log line, now say only that the
  address is in a range the deployment blocks.

Verified on 2026-12-22 on Linux, with a stub resolver and no connection off the machine: the new cases in
`manifest/src/read-server.test.ts`, `identity/src/avatar-import.test.ts` and `host/src/provider.test.ts` failed before
the change and pass after it.

Left: a refusal for an address that is not public still names that address to the person, as before.
