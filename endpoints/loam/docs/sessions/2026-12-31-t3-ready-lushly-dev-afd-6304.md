# MCP journal evidence

- Date: 2026-12-31
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6304`

Refs #6304. The kernel can record its own checks after an MCP call without declaring them
to clients. A held autonomy read reproduced the divergence on `setting-get`. The MCP overlap
tests now replay that call after the project closes, along with the app and refusal cases.
The other interfaces, workspace decisions and remaining reads are later work.
