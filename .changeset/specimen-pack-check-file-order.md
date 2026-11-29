---
"@lushly-dev/specimen": patch
---

`checkPack` reports a catalog's unlisted component, pattern and copy records in path order, as it already reports everything else, instead of in the order the files were read (#3208). Its problems no longer depend on the order a filesystem lists a pack's directory, so two readers of the same pack get the same verdict in the same order.
