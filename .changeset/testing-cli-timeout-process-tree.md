---
"@lushly-dev/afd-testing": patch
---

`CliWrapper` ends the processes a command started, not only the command, when its timeout passes, and the calling program can then exit. Before, they kept running and held the caller open until they ended by themselves. The command is now killed (`SIGKILL`) where it was sent `SIGTERM` (#5894).
