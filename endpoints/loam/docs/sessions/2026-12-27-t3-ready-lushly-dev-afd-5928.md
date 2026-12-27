# The hosted server reloads a TLS key that is a link

- Date: 2026-12-27
- Area: phase 6, hosts and distribution
- Pull request: on `t3/ready-lushly-dev-afd-5928`, for [#5928](https://github.com/lushly-dev/afd/issues/5928)

`loam-host start` accepted a `tls.key_file` that is a symbolic link, as Certbot's is, and `SIGHUP` then
refused it, so the server kept the old certificate until a restart. Start and reload now read the key
through one function, `readTlsKey` in `packages/host/src/secrets.ts`. It follows the link, opens the file
once and checks that opened file: a regular file with no group or other permission bits.

Two rules changed with it, both decided on the issue:

- Start now refuses a pipe, a device or a directory, at once even when a pipe has no writer.
- Reload no longer checks who owns the key, since start never did.

The reason is in [section 9 of the specification](../phases/6-hosts/spec.md#9-the-production-profile-milestone-m2),
and the Certbot layout is in the [deploy guide](../guides/deploy.md). Verified on 2026-12-27 on Linux by
`check.test.ts` and `production.test.ts`, each seen failing first. Windows was not run by hand.
