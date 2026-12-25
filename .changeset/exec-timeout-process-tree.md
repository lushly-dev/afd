---
"@lushly-dev/afd-core": patch
---

`exec()` returns at its `timeout`, or when `maxOutputBytes` is exceeded, even when the command started another process that shares its output. It now ends the processes the command started too (`taskkill /T` on Windows), and returns within about a second if one it could not end still holds the output open. Before, it waited until that process ended by itself (#5711).
