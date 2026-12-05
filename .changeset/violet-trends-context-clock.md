---
"@lushly-dev/violet-afd": patch
---

`analyze.trends` measures its range from the host's clock (`CommandContext.now`), the one `analyze.snapshot` stamps checks with, so under an injected clock an open-ended call reads back a snapshot just recorded and relative spans start from the app's own now (#3932).
