---
"lushly-botcore": patch
---

### Fixed

- **`github_issue_list` lists only issues** ([#5751](https://github.com/lushly-dev/afd/issues/5751)). GitHub's issues endpoint returns pull requests too, and they were listed as issues and took places in `page_size`. The connector now leaves them out and reads further pages to fill the one asked for. `page` counts pages of issues, so a later page takes one request for each GitHub page before it.
