# Refused commands in the agents pane

- Date: 2026-12-29
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [branch for #6479](https://github.com/lushly-dev/afd/pulls?q=head%3At3%2Fready-lushly-dev-afd-6479)

An ordinary agent tried a builder command and a nonexistent Pictures command. Chromium showed that
both reached the panel as complete calls with an error string naming the unknown tool. The panel
now says Failed for those refusals. The mounted Pictures test failed on both labels before the fix
and passed afterward, including the specialist handoff, successful commands and approval request.
The web budget passed with the panel and its imports at 58,969 of 72,800 gzip bytes.
