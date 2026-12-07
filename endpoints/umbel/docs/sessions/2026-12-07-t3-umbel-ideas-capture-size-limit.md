# A capture's size limit in the Ideas plugin

- Date: 2026-12-07
- Area: the Ideas plugin
- Pull request: [#4607](https://github.com/lushly-dev/afd/pull/4607), on `t3/umbel-ideas-capture-size-limit`

The owner answered the third question in [#4534](https://github.com/lushly-dev/afd/issues/4534) on 2026-12-07: refuse
`ideas-capture` past a stated number of wordings, and suggest fewer items per call. This session added the pack limit
`capture_wordings`. It is optional and defaults to 100 000, the size [#4369](https://github.com/lushly-dev/afd/issues/4369)
measured a whole 64-item call to fit on a slow machine. Past it, the most distinct statements a call may hold falls in
proportion. A larger call is refused `QUOTA_EXCEEDED` before anything is drawn or written, and `details.maxItems`
gives the most that fit. The [Ideas specification](../plugins/ideas/spec.md#amendments-from-4534-a-captures-size-limit)
records the design as rows L-1 to L-5.

**Verified.** On Hero on 2026-12-07, `cargo test -p umbel-plugin-ideas --test it -- capture:: pack::` passed, and
clippy with `-D warnings` was clean. The release scale cases ran on shadow-3, which was idle. At 100 000 ideas a call of
64 was refused in 305 ms and calls of 63 took a median of 22.5 s (22.1 to 22.8 s) against the 25-second deadline. At
400 000 a call of 64 was refused in 1 256 ms, at most 15 fitting, and calls of 15 took a median of 17.8 s (17.4 to
18.1 s). The 1-minute load was 1.1 to 1.3. At 25 000 calls of 64 took 15.1 s. Those runs were at the first commit,
before the check moved ahead of step 2; the move changes no work on a served call.

**Left.** Two of #4534's questions are the owner's to decide: fewer syncs per capture, and keeping one connection for
`meta` reads. `ideas-match` has no limit, because the owner's answer named capture.
