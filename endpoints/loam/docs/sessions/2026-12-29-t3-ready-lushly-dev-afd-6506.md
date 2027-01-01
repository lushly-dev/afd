# Mail reply sets under a call deadline

- Date: 2026-12-29
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6506` for [#6506](https://github.com/lushly-dev/afd/issues/6506)

A timed whole-set send leaves the remaining replies open when another reply like the slowest
one so far would use the time reserved for finishing the call. The person can review the new
revision and send the rest. A single stalled handover can still have an uncertain outcome.

On December 29, `cargo test --locked --test replysets slow_fifty` reproduced a timeout and
an unknown set with 50 replies on scripted iCloud servers. The regression checks the saved
partial set against the messages received by SMTP.

On December 31, after merging #6507, the same 50-reply check passed on scripted Gmail
with delayed send acknowledgements (`cargo test --locked --test gmail_send slow_fifty`).
