---
"lushly-botcore": patch
---

### Fixed

- **The factory's records survive a write cut short by a full disk** (lushly-dev/afd#5853). The next append to `records.jsonl` or `log.jsonl` cuts a partial last line instead of joining its record to it, which made the file unreadable for good; reading works again from that append on. A last line that lacks only its newline is kept. Appends now take a kernel lock on `append.lock` in the state directory, so a line another process is still writing is never cut.
