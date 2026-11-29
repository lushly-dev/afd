---
"lushly-botcore": patch
---

### Fixed

- **`disk-remove-proof` and `disk-reclaim` read the Windows process listing when a command line holds a line break.** One running process whose command line held one (a `python -c` script of several lines) made the whole Win32 listing unreadable, so every proof worktree looked busy and was kept. Line breaks in a command line now read as spaces, the listing parts processes only at its own line ends (not at `U+2028`, `\x85` or a form feed inside a command line), and a pid listed twice makes it unreadable rather than letting a command line forge another process's entry.
