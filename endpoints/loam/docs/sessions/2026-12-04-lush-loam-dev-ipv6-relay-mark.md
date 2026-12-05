# The development profile's `[::1]` check and the static lane's relay mark

- Date: 2026-12-04
- Area: phase 6, hosts and distribution
- Pull request: [#4214](https://github.com/lushly-dev/afd/pull/4214), on `lush/loam-dev-ipv6-relay-mark`

Two follow-ups of [#3396](https://github.com/lushly-dev/afd/issues/3396), each answered by the owner
on 2026-12-04 through the Focus page.

[#3828](https://github.com/lushly-dev/afd/issues/3828), D187: `loam-host dev` binds the shell on
`127.0.0.1` alone, as before, and now refuses to start with `HOST_PORT_TAKEN` when another process
holds the same port on `[::1]`, where a browser may resolve `localhost`. A recorded port names
`dev.json`, a `--port` names the flag, and the message says `[::1]`. A free pick, in `dev` and in
`bootstrap --dev`, skips such a port. The sandbox's origin is `127.0.0.1`, so its port is not
checked on `[::1]`. The check is a bind it closes at once and a connection, since macOS and Windows
may let a bind share a port with a wildcard `[::]` holder; a host with no IPv6 loopback, or one that
refuses the check, starts as before.

[#3837](https://github.com/lushly-dev/afd/issues/3837), D188: the web shell reads
`Loam-Relay-Refusal` only when the projection's host is `hosted`. `mount.ts` splits its fetch into
`boundedFetch`, which never reads the mark, and `relayFetch`, which does; the web ports pass
`relayed` to the mount chunk, whose `mountPorts` gives `createMountTransport` the session refresh
as `relay`, so a static deployment's transport has no refresh at all. On a static deployment a
marked answer is phase 1's, `MOUNT_UNAUTHORIZED` for 401 and 403 and `MOUNT_UNREACHABLE`
otherwise, with no session refresh and no transport close.

The first version kept the transports' wrappers in `session-refresh.ts`, in first paint, and took
its gzip to 109,603 bytes against a ceiling of 109,600 (`main` measured 109,594). `mountPorts` now
builds them in the lazy `mount` chunk: first paint is 365,732 bytes minified and 109,558 gzip, under
`main`'s 365,848 and 109,594. No ceiling moved. First paint's gzip also shifts by a few bytes with
the hashes of the chunks it names, so 6 bytes of room is thinner than it looks.

Verified 2026-12-04 on Linux with Node 26: `loam-host`'s `dev-files` and `dev` units, and
`loam-web`'s `mount`, `session-refresh`, `ports-relay` and `mount-desktop` units. Each new test
failed with its fix taken out: the `[::1]` refusals against the earlier `dev.ts`, the static lane's
cases with the mark read on every lane, and the ports case with `relayed` not passed.
`bootstrap --dev`'s pick has no case of its own: it calls the same `bindFreeDevPort` option the
`dev-files` unit holds.

The connection half of the `[::1]` check has a unit of its own, run on Linux; the check was not
run on macOS or Windows, where it matters most. On Linux the bind half alone already refuses a
wildcard `[::]` holder.
