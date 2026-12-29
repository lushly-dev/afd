# A view hands its app plain bytes (#6453)

- Date: 2026-12-29
- Area: phase 5, bus, copilot and mounted servers
- Pull request: the one that adds this file, on `lush/loam-page-bytes`

A mounted app's page could hand its app only a picture. An app for recordings, sound or documents had
to send its file as text in ordinary arguments, which the journal keeps. A tool now takes plain bytes in
a file argument whose mark names `application/octet-stream` in `accept`. A larger file goes over in parts
of at most 8 MiB, which the app joins. A mark without that type keeps the rule for pictures.

The bytes take the route a picture's do: apart from the input, and so from the gates, `inputBytes` and the
journal, and back in only for the message to the instance. The sizes and the rate are the same.

Checked with `mounted-call.test.ts` (the mark in every place it can be, other types, the bounds) and
`mounted-view-calls.test.ts` (two parts through the whole kernel to the instance, and what the journal has).
What is left: nothing here. MCP's File Uploads extension, which sends a file outside the call, is #2508.
